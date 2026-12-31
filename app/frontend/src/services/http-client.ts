import {
  legacyRequestFallback,
  legacyResponseFallback,
  legacyFailureMatches,
  routes,
} from '../../../contracts/http/routes.mjs';
import * as sdk from '../generated/api/sdk.gen.ts';
import {
  zApiErrorResponse,
  zForegroundMailEvent,
  zMailAttachmentQuery2,
  zMailRawMessageQuery,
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
import type { DesktopHttpResponse } from '../lib/platform/types.ts';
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
    if (
      baseUrl !== resolveBaseUrl() ||
      scope !== getMemoryCacheScope() ||
      desktopServer !== (isDesktopRuntime() ? getActiveDesktopServer() : null)
    ) {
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
  const req =
    input instanceof Request ? input : new Request(new URL(String(input), serverUrl), init);
  const parsedUrl = new URL(req.url, serverUrl);
  if (parsedUrl.origin !== new URL(serverUrl).origin) throw invalid(400, 'invalid_request');
  const path = parsedUrl.pathname + parsedUrl.search;
  const headers: Record<string, string> = {};
  req.headers.forEach((value, key) => {
    headers[key] = value;
  });
  const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await req.text();
  // Native IPC cannot be cancelled. Recheck after serializing the body, pin the
  // original server, and reject its result after a scope change or abort.
  context.ensureCurrent();
  const isBinaryDownload =
    req.method === 'GET' &&
    (parsedUrl.pathname === '/api/mail/attachment' ||
      parsedUrl.pathname === '/api/mail/message/raw' ||
      parsedUrl.pathname === '/api/account/chat/attachments/download' ||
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
  const body = new ReadableStream<Uint8Array>(
    {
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
          if (done) {
            cleanup();
            target.close();
          } else target.enqueue(value);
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
    },
    { highWaterMark: 0 },
  );
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

export function binaryApiHref(id: ApiRouteId, query: Record<string, string>): string {
  const route = Object.hasOwn(routes, id) ? routes[id] : undefined;
  // Only these two URLs are rendered synchronously (the actual transfer also
  // validates at its own boundary). Other binary operations use the SDK.
  const schema =
    id === 'mailAttachment'
      ? zMailAttachmentQuery2
      : id === 'mailRawMessage'
        ? zMailRawMessageQuery
        : undefined;
  const typed = legacyParameters(query, route?.queryTypes);
  if (!route || route.transport !== 'binary' || !schema?.safeParse(typed).success) {
    throw invalid(400, 'invalid_request');
  }
  const entries = new URLSearchParams(query);
  return route.path + (entries.size ? '?' + entries.toString() : '');
}

// Older desktop bundles validate strict response shapes; these reads opt in
// to new mail metadata regardless of which API adapter the caller uses.
function operationHeaders(id: string): Record<string, string> | undefined {
  if (id === 'accountSession' || id === 'accountLogin') return { 'x-getrich-vaultwarden': '1' };
  if (id === 'mailSend') return { 'x-getrich-mail-send-protocol': '4' };
  if (id === 'mailSendStatus') return { 'x-getrich-mail-send-protocol': '3' };
  if (id === 'mailHealthSummary') return { 'x-getrich-mail-health': '2' };
  if (id === 'mailInbox') return { 'x-getrich-mail-identity': '1' };
  return id === 'mailThread' || id === 'mailMessage'
    ? { 'x-getrich-mail-sent': '1', 'x-getrich-mail-assets': '1' }
    : undefined;
}

const accountSessionRejected = new EventTarget();

function isAccountLoginRequired(data: unknown): boolean {
  return (
    typeof data === 'object' && data !== null && 'error' in data && data.error === 'login_required'
  );
}

export function subscribeAccountSessionRejected(listener: EventListener): () => void {
  accountSessionRejected.addEventListener('rejected', listener);
  return () => accountSessionRejected.removeEventListener('rejected', listener);
}

type OperationSchemaLoader = NonNullable<ReturnType<typeof operationSchemaLoader>>;
type OperationSchemas = Awaited<ReturnType<OperationSchemaLoader['load']>>;
type RequestValues = { body?: unknown; path?: unknown; query?: unknown };
type AccountOperationResponse<K extends keyof typeof sdk> = NonNullable<
  Extract<Awaited<ReturnType<(typeof sdk)[K]>>, { data: unknown }>['data']
>;
type AccountOperationOptions<K extends keyof typeof sdk> = NonNullable<
  Parameters<(typeof sdk)[K]>[0]
>;

function strictInteger(value: string): number {
  if (!/^-?\d+$/.test(value)) throw invalid(400, 'invalid_request');
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw invalid(400, 'invalid_request');
  return parsed;
}

/** Only the pre-existing string-query compatibility API needs wire conversion.
 * Generated typed callers are checked without coercion; no body/response is
 * converted into the TypeScript type asserted at a call site.
 */
function legacyParameters(
  values: Record<string, string> | undefined,
  types: Readonly<Record<string, string>> | undefined,
): Record<string, unknown> | undefined {
  if (!values) return undefined;
  return Object.fromEntries(
    Object.entries(values).map(([key, value]) => {
      if (!types || !Object.hasOwn(types, key)) throw invalid(400, 'invalid_request');
      let typed: unknown = value;
      switch (types[key]) {
        case 'integer':
          typed = strictInteger(value);
          break;
        case 'number':
          if (
            !/^-?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value) ||
            !Number.isFinite(Number(value))
          )
            throw invalid(400, 'invalid_request');
          typed = Number(value);
          break;
        case 'boolean':
          if (value !== 'true' && value !== 'false') throw invalid(400, 'invalid_request');
          typed = value === 'true';
          break;
      }
      return [key, typed];
    }),
  );
}

function validateInput(
  id: string,
  schemas: OperationSchemas,
  values: RequestValues,
  bodyError = 'invalid_request',
): RequestValues {
  const adjusted = legacyRequestFallback(id, values.body);
  if (!adjusted.success) throw invalid(400, bodyError);
  const body = adjusted.data;
  if (schemas.body) {
    if ((schemas.bodyRequired || body !== undefined) && !schemas.body.safeParse(body).success)
      throw invalid(400, bodyError);
  } else if (body !== undefined) throw invalid(400, bodyError);
  for (const [name, schema] of [
    ['query', schemas.query],
    ['path', schemas.path],
  ] as const) {
    const value = values[name];
    const known = name === 'query' ? schemas.queryTypes : schemas.pathTypes;
    if (
      value !== undefined &&
      (typeof value !== 'object' ||
        value === null ||
        Array.isArray(value) ||
        Object.keys(value).some((key) => !known || !Object.hasOwn(known, key)))
    )
      throw invalid(400, 'invalid_request');
    if (
      schema
        ? !schema.safeParse(value === undefined ? {} : value).success
        : value != null && (typeof value !== 'object' || Object.keys(value).length > 0)
    )
      throw invalid(400, 'invalid_request');
  }
  return { ...values, body };
}

function responseContract(schemas: OperationSchemas, status: number) {
  return (
    schemas.responses[String(status)] ??
    schemas.responses[String(Math.floor(status / 100)) + 'XX'] ??
    schemas.responses.default
  );
}
function specificError(loader: OperationSchemaLoader, status: number) {
  return loader.specificErrorStatuses?.some(
    (key) =>
      key === String(status) ||
      key === String(Math.floor(status / 100)) + 'XX' ||
      key === 'default',
  );
}
function validErrorData(id: string, status: number, data: unknown, schemas?: OperationSchemas) {
  if (data == null || typeof data === 'string') return null;
  // The shared infrastructure may return a standard auth/network error even
  // for operations with a more specific business failure representation.
  if (zApiErrorResponse.safeParse(data).success) return data;
  const declared = schemas && responseContract(schemas, status);
  if (declared?.transport === 'json' && declared.schema) {
    if (
      !declared.schema.safeParse(data).success ||
      (['pushAck', 'pushTest'].includes(id) && !legacyFailureMatches(id, data))
    )
      throw invalid(502);
  } else if (!legacyFailureMatches(id, data)) throw invalid(502);
  return data;
}

function emitSessionRejected(
  id: string,
  status: number,
  data: unknown,
  context: RequestContext,
  legacy: boolean,
) {
  if (
    status === 401 &&
    !context.signal?.aborted &&
    (!legacy || !['accountLogin', 'accountSession', 'accountLogout'].includes(id)) &&
    (isDesktopRuntime()
      ? isAccountLoginRequired(data)
      : !legacy || routes[id]?.path.startsWith('/api/account/'))
  )
    accountSessionRejected.dispatchEvent(new Event('rejected'));
}

async function readJsonResponse(
  id: string,
  response: Response,
  schemas: OperationSchemas,
  context: RequestContext,
  allowBinary: boolean,
): Promise<RequestApiResult> {
  const contract = responseContract(schemas, response.status);
  if (!contract) throw invalid(502, 'missing_response_schema');
  if (contract.transport === 'empty') return { response };
  if (contract.transport === 'binary') {
    if (!allowBinary) throw invalid(502, 'invalid_response');
    return { response: guardStreamingResponse(response, context) };
  }
  if (contract.transport !== 'json' || !contract.schema) throw invalid(502, 'invalid_response');
  const media = response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
  if (media && !contract.contentTypes.includes(media)) {
    void response.body?.cancel().catch(() => {});
    throw invalid(502);
  }
  const data: unknown = await response.json().catch(() => {
    context.ensureCurrent();
    throw invalid(502);
  });
  context.ensureCurrent();
  if (!contract.schema.safeParse(data).success || !legacyResponseFallback(id, data))
    throw invalid(502);
  return { response, data };
}

async function dispatchOperation(
  id: string,
  context: RequestContext,
  values: RequestValues,
  options: { keepalive?: boolean; signal?: AbortSignal },
) {
  const operation = Object.hasOwn(sdk, id)
    ? (sdk[id as keyof typeof sdk] as unknown as (
        options: RequestValues & {
          baseUrl: string;
          signal?: AbortSignal;
          keepalive?: boolean;
          headers?: HeadersInit;
          credentials: 'same-origin';
          cache: 'no-store';
          redirect: 'error';
          parseAs: 'stream';
          responseStyle: 'fields';
          throwOnError: false;
          fetch: typeof fetch;
        },
      ) => Promise<{ response?: Response; error?: unknown }>)
    : undefined;
  if (typeof operation !== 'function') throw invalid(400, 'invalid_request');
  const result = await operation({
    ...values,
    ...options,
    baseUrl: context.baseUrl,
    headers: operationHeaders(id),
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    parseAs: 'stream',
    responseStyle: 'fields',
    throwOnError: false,
    fetch: (input, init) => desktopAwareFetch(context, input, init),
  });
  context.ensureCurrent();
  if (!result.response) throw result.error ?? invalid(502);
  return { response: result.response, error: result.error };
}

export async function requestApi<T = unknown>(
  id: ApiRouteId | string,
  { query, payload, signal, keepalive }: RequestApiOptions = {},
): Promise<RequestApiResult<T>> {
  const context = captureRequestContext(signal);
  context.ensureCurrent();
  const route = Object.hasOwn(routes, id) ? routes[id as ApiRouteId] : undefined;
  const loader = operationSchemaLoader(id);
  if (!route || !loader || !['json', 'binary'].includes(route.transport))
    throw invalid(400, 'invalid_request');
  const validated =
    !loader.parallelRead || query !== undefined || payload !== undefined
      ? await loader.load()
      : null;
  context.ensureCurrent();
  const pending =
    validated === null
      ? loader.load().then(
          (schemas) => ({ ok: true as const, schemas }),
          (error: unknown) => ({ ok: false as const, error }),
        )
      : null;
  const values = validated
    ? validateInput(
        id,
        validated,
        {
          body: payload,
          ...(validated.path
            ? { path: legacyParameters(query, validated.pathTypes) }
            : { query: legacyParameters(query, validated.queryTypes) }),
        },
        route.bodyError,
      )
    : {};
  const { response, error } = await dispatchOperation(id, context, values, { signal, keepalive });
  if (!response.ok) {
    let schemas = validated;
    if (!schemas && specificError(loader, response.status)) {
      const result = await pending;
      if (result?.ok) schemas = result.schemas;
      else if (result) throw result.error;
    }
    context.ensureCurrent();
    const data = validErrorData(id, response.status, error, schemas ?? undefined);
    emitSessionRejected(id, response.status, data, context, true);
    return { response, data: data as T };
  }
  const result = pending ? await pending : null;
  context.ensureCurrent();
  if (result && !result.ok) throw result.error;
  const schemas = validated ?? result?.schemas;
  if (!schemas) throw invalid(502, 'missing_response_schema');
  return (await readJsonResponse(
    id,
    response,
    schemas,
    context,
    route.transport === 'binary',
  )) as RequestApiResult<T>;
}

export async function requestAccountOperation<K extends keyof typeof sdk>(
  id: K,
  options: {
    signal?: AbortSignal;
    body?: AccountOperationOptions<K> extends { body?: infer B } ? B : never;
    path?: AccountOperationOptions<K> extends { path?: infer P } ? P : never;
    query?: AccountOperationOptions<K> extends { query?: infer Q } ? Q : never;
  } = {},
): Promise<AccountOperationResponse<K>> {
  const operationId = String(id);
  const loader = operationSchemaLoader(operationId);
  if (!loader) throw invalid(502, 'missing_response_schema');
  if (!['json', 'empty'].includes(routes[operationId]?.transport ?? ''))
    throw invalid(400, 'invalid_request');
  const context = captureRequestContext(options.signal);
  context.ensureCurrent();
  // Parameter-free reads may overlap the network with cold validator loading.
  // No required or supplied parameter is sent without prior validation.
  const validated =
    !loader.parallelRead ||
    options.body !== undefined ||
    options.path !== undefined ||
    options.query !== undefined
      ? await loader.load()
      : null;
  context.ensureCurrent();
  const pending =
    validated === null
      ? loader.load().then(
          (schemas) => ({ ok: true as const, schemas }),
          (error: unknown) => ({ ok: false as const, error }),
        )
      : null;
  const values = validated ? validateInput(operationId, validated, options) : options;
  const { response, error } = await dispatchOperation(operationId, context, values, {
    signal: options.signal,
  }).catch((failure: unknown) => {
    context.ensureCurrent();
    if (failure instanceof DOMException && failure.name === 'AbortError') throw failure;
    if (typeof failure === 'object' && failure !== null && 'code' in failure && 'status' in failure)
      throw failure;
    throw invalid(502, 'connection_request_failed');
  });
  if (!response.ok) {
    let schemas = validated;
    if (!schemas && specificError(loader, response.status)) {
      const result = await pending;
      if (result?.ok) schemas = result.schemas;
      else if (result) throw result.error;
    }
    context.ensureCurrent();
    const data = validErrorData(operationId, response.status, error, schemas ?? undefined);
    emitSessionRejected(operationId, response.status, data, context, false);
    const errorCode =
      typeof data === 'object' && data !== null && 'error' in data && typeof data.error === 'string'
        ? data.error
        : 'connection_request_failed';
    const err = invalid(response.status, errorCode) as ApiContractError & { retryAfter?: number };
    const retry = response.headers.get('Retry-After');
    if (retry && /^\d+$/.test(retry.trim())) err.retryAfter = Number(retry.trim());
    throw err;
  }
  const result = pending ? await pending : null;
  context.ensureCurrent();
  if (result && !result.ok) throw result.error;
  const schemas = validated ?? result?.schemas;
  if (!schemas) throw invalid(502, 'missing_response_schema');
  const parsed = await readJsonResponse(operationId, response, schemas, context, false);
  context.ensureCurrent();
  return parsed.data as AccountOperationResponse<K>;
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
  const loader = operationSchemaLoader('agentRunsStream');
  if (!loader) throw invalid(502, 'missing_response_schema');
  const schemas = await loader.load();
  const validated = validateInput('agentRunsStream', schemas, { body });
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
    body: JSON.stringify(validated.body),
    signal,
  });
  ensureCurrent();
  if (response.status === 401 && !signal?.aborted) {
    accountSessionRejected.dispatchEvent(new Event('rejected'));
  }
  if (!response.ok) {
    const payload: unknown = await response.json().catch(() => null);
    ensureCurrent();
    const data = validErrorData('agentRunsStream', response.status, payload, schemas);
    throw invalid(
      response.status,
      typeof data === 'object' && data !== null && 'error' in data && typeof data.error === 'string'
        ? data.error
        : 'agent_stream_failed',
    );
  }
  const media = response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
  if (
    responseContract(schemas, response.status)?.transport !== 'sse' ||
    media !== 'text/event-stream'
  ) {
    void response.body?.cancel().catch(() => {});
    throw invalid(502);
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
  const route = Object.hasOwn(routes, id) ? routes[id] : undefined;
  const loader = operationSchemaLoader(id);
  if (!route || !loader || route.transport !== 'upload') throw invalid(400, 'invalid_request');
  const schemas = await loader.load();
  context.ensureCurrent();
  validateInput(id, schemas, { query: legacyParameters(query, schemas.queryTypes) });
  const searchParams = new URLSearchParams(query);
  const qs = searchParams.toString();
  const targetUrl = new URL(qs ? `${route.path}?${qs}` : route.path, context.baseUrl);
  if (targetUrl.origin !== new URL(context.baseUrl).origin) throw invalid(400, 'invalid_request');

  function parseUploadResult(status: number, text: string, contentType?: string | null): T {
    context.ensureCurrent();
    let data: unknown = null;
    try {
      data = JSON.parse(text);
    } catch {
      /* Non-JSON failure retains HTTP status. */
    }
    if (status < 200 || status >= 300) {
      const error = validErrorData(id, status, data, schemas);
      emitSessionRejected(id, status, error, context, true);
      throw invalid(
        status,
        typeof error === 'object' &&
          error !== null &&
          'error' in error &&
          typeof error.error === 'string'
          ? error.error
          : 'upload_failed',
      );
    }
    const contract = responseContract(schemas, status);
    const media = contentType?.split(';')[0].trim().toLowerCase();
    if (
      contract?.transport !== 'json' ||
      (media && !contract.contentTypes.includes(media)) ||
      !contract.schema?.safeParse(data).success ||
      !legacyResponseFallback(id, data)
    )
      throw invalid(502);
    return data as T;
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
    return parseUploadResult(res.status, res.body, new Headers(res.headers).get('Content-Type'));
  }

  if (typeof XMLHttpRequest !== 'undefined' && file instanceof Blob) {
    return new Promise<T>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      let unsubscribe: (() => void) | undefined;
      const cleanup = () => {
        unsubscribe?.();
        options?.signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        cleanup();
        xhr.abort();
        reject(new DOMException('Upload aborted', 'AbortError'));
      };
      if (options?.signal?.aborted) {
        onAbort();
        return;
      }
      options?.signal?.addEventListener('abort', onAbort, { once: true });
      unsubscribe = subscribeCacheScope(() => {
        try {
          context.ensureCurrent();
        } catch (failure) {
          cleanup();
          xhr.abort();
          reject(failure);
        }
      });
      xhr.open('POST', targetUrl.href, true);
      xhr.withCredentials = true;
      xhr.setRequestHeader('Content-Type', contentType);
      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable) {
          options?.onProgress?.(event.loaded, event.total);
        }
      };
      xhr.onload = () => {
        cleanup();
        try {
          resolve(
            parseUploadResult(xhr.status, xhr.responseText, xhr.getResponseHeader('Content-Type')),
          );
        } catch (error) {
          reject(error);
        }
      };
      xhr.onerror = () => {
        cleanup();
        try {
          context.ensureCurrent();
        } catch (error) {
          reject(error);
          return;
        }
        reject(invalid(0, 'network_error'));
      };
      context.ensureCurrent();
      xhr.send(file);
    });
  }

  const body = file instanceof Uint8Array ? (file as unknown as BodyInit) : file;
  const response = await desktopAwareFetch(context, targetUrl.href, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': contentType },
    body,
    signal: options?.signal,
  });
  context.ensureCurrent();
  const text = await response.text();
  return parseUploadResult(response.status, text, response.headers.get('Content-Type'));
}

export type ForegroundMailPayload = ForegroundMailEvent;
export type WorkspaceNotificationPayload = WorkspaceNotificationEvent;

export function watchNotificationStream(
  onMail: (event: ForegroundMailPayload) => void | Promise<void>,
  onNotification?: (event: WorkspaceNotificationPayload) => void | Promise<void>,
  signal?: AbortSignal,
  onTransportChange?: (open: boolean) => void,
  onChatChanged?: () => void,
  signalsOnly = false,
): () => void {
  // Native HTTP sessions live in the desktop bridge, not the webview cookie
  // jar. Until that bridge supports SSE, its existing notification poller owns
  // delivery; opening a webview EventSource would use the wrong session.
  if (signal?.aborted || isDesktopRuntime() || typeof EventSource === 'undefined') {
    onTransportChange?.(false);
    return () => {};
  }
  const context = captureRequestContext(signal);
  const url = new URL(routes.pushForeground.path, context.baseUrl);
  if (signalsOnly) url.searchParams.set('signalsOnly', 'true');
  const source = new EventSource(url.href);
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
  source.addEventListener('open', () => {
    if (current()) onTransportChange?.(true);
  });
  source.addEventListener('error', () => {
    if (current()) onTransportChange?.(false);
  });
  source.addEventListener('mail', (event: MessageEvent<string>) => {
    if (signalsOnly || !current()) return;
    try {
      const parsed = zForegroundMailEvent.safeParse(JSON.parse(event.data));
      if (parsed.success)
        void Promise.resolve(onMail(parsed.data as ForegroundMailPayload)).catch(() => {});
    } catch {
      /* Ignore malformed events. */
    }
  });
  source.addEventListener('chat.changed', (event: MessageEvent<string>) => {
    if (event.data === 'invalidate' && current()) onChatChanged?.();
  });
  source.addEventListener('notification', (event: MessageEvent<string>) => {
    if (signalsOnly || !onNotification || !current()) return;
    try {
      const parsed = zWorkspaceNotificationEvent.safeParse(JSON.parse(event.data));
      if (parsed.success)
        void Promise.resolve(onNotification(parsed.data as WorkspaceNotificationPayload)).catch(
          () => {},
        );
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

export function uploadWebDavBinary<T>(
  query: { directory: string; filename: string; overwrite?: boolean },
  file: Blob | Uint8Array,
  options?: {
    contentType?: string;
    signal?: AbortSignal;
    onProgress?: (loaded: number, total: number) => void;
  },
): Promise<T> {
  return uploadBinaryApi<T>(
    'webdavUpload',
    {
      directory: query.directory,
      filename: query.filename,
      ...(query.overwrite === undefined ? {} : { overwrite: String(query.overwrite) }),
    },
    file,
    options,
  );
}

export async function downloadWebDavBinary(path: string, signal?: AbortSignal): Promise<Response> {
  const { response, data } = await requestApi<{ error?: string }>('webdavDownload', {
    query: { path },
    signal,
  });
  if (!response.ok) throw invalid(response.status, data?.error ?? 'download_failed');
  if (
    response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !==
    'application/octet-stream'
  ) {
    void response.body?.cancel().catch(() => {});
    throw invalid(502);
  }
  return response;
}

const MAX_VAULT_ICON_BYTES = 1024 * 1024;
const VAULT_ICON_IMAGE_TYPES = new Set([
  'image/png', 'image/x-icon', 'image/vnd.microsoft.icon', 'image/webp',
  'image/jpeg', 'image/gif', 'image/bmp', 'image/svg+xml',
]);

function vaultIconImageType(value?: string | null): string | null {
  const mime = value?.split(';')[0]?.trim().toLowerCase();
  return mime && VAULT_ICON_IMAGE_TYPES.has(mime) ? mime : null;
}

async function browserVaultIcon(url: URL, signal: AbortSignal): Promise<Blob | null> {
  if (url.origin !== globalThis.location?.origin) return null;
  const response = await fetch(url, {
    credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
    cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
  });
  const mime = vaultIconImageType(response.headers.get('content-type'));
  const length = Number(response.headers.get('content-length'));
  if (response.status !== 200 || !mime || length > MAX_VAULT_ICON_BYTES || !response.body) {
    void response.body?.cancel().catch(() => {});
    return null;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_VAULT_ICON_BYTES) {
        await reader.cancel();
        return null;
      }
      chunks.push(new Uint8Array(value));
    }
  } finally {
    reader.releaseLock();
  }
  return total ? new Blob(chunks, { type: mime }) : null;
}

function decodeDesktopVaultIcon(response: DesktopHttpResponse | null | undefined): Blob | null {
  if (!response) return null;
  const mime = vaultIconImageType(response.headers['content-type']);
  const encoded = response.bodyBase64;
  if (response.status !== 200 || !mime || !encoded || encoded.length > Math.ceil(MAX_VAULT_ICON_BYTES / 3) * 4) return null;
  let raw: string;
  try { raw = atob(encoded); } catch { return null; }
  if (!raw.length || raw.length > MAX_VAULT_ICON_BYTES) return null;
  const bytes = Uint8Array.from(raw, (c) => c.charCodeAt(0));
  return new Blob([bytes], { type: mime });
}

function validVaultIconUrl(url: URL): boolean {
  const m = /^\/(?:vault\/)?icons\/([a-z0-9.-]+)\/icon\.png$/.exec(url.pathname);
  const host = m?.[1];
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      url.search || url.hash || !host || host.length > 253 || !host.includes('.') ||
      !/^[a-z]/.test(host.split('.').at(-1) ?? '') ||
      !host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return false;
  return true;
}

export const VAULT_ICON_BATCH_SIZE = 8;

/** Fetch a bounded set of icons from the configured Vaultwarden mount. */
export async function requestVaultSiteIcons(urls: URL[], signal: AbortSignal): Promise<Array<Blob | null>> {
  signal.throwIfAborted();
  if (urls.length === 0 || urls.length > VAULT_ICON_BATCH_SIZE || urls.some(url => !validVaultIconUrl(url))) {
    return urls.map(() => null);
  }
  if (!isDesktopRuntime()) {
    return Promise.all(urls.map(url => browserVaultIcon(url, signal).catch(() => null)));
  }
  const server = getActiveDesktopServer();
  if (!server || urls.some(url => url.origin !== server || !url.pathname.startsWith('/vault/icons/'))) {
    return urls.map(() => null);
  }
  const responses = await desktopPlatform.vaultSiteIcons(server, urls.map(url => url.pathname), signal);
  signal.throwIfAborted();
  return urls.map((_, index) => decodeDesktopVaultIcon(responses[index]));
}
