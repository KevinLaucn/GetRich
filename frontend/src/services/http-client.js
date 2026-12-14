import {
  apiFailureMatches,
  foregroundMail,
  parseQuery,
  routes,
} from '../../../contracts/http/routes.mjs';

const invalid = (status, code = 'invalid_response') =>
  Object.assign(new Error('API contract violation'), { code, status });

const accountSessionRejected = new EventTarget();

export function subscribeAccountSessionRejected(listener) {
  accountSessionRejected.addEventListener('rejected', listener);
  return () => accountSessionRejected.removeEventListener('rejected', listener);
}

export async function requestApi(id, { query, payload, signal, keepalive } = {}) {
  const route = Object.hasOwn(routes, id) ? routes[id] : undefined;
  const entries = new URLSearchParams(query);
  if (
    !route ||
    !['json', 'binary'].includes(route.transport) ||
    !parseQuery(route, entries).success
  )
    throw invalid(400, 'invalid_request');
  const url = route.path + (entries.size ? '?' + entries : '');
  const input = route.body?.safeParse(payload);
  if (input ? !input.success : payload !== undefined)
    throw invalid(400, route.bodyError ?? 'invalid_request');
  const response = await fetch(url, {
    method: route.method,
    signal,
    keepalive,
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    ...(input?.data !== undefined
      ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input.data) }
      : {}),
  });
  if (
    response.status === 401 && !signal?.aborted && route.path.startsWith('/api/account/') &&
    id !== 'accountLogin' && id !== 'accountSession' && id !== 'accountLogout'
  ) accountSessionRejected.dispatchEvent(new Event('rejected'));
  if (response.ok && route.transport === 'binary') return { response };
  const data = await response.json().catch(() => null);
  if (response.ok) {
    if (!route.response.safeParse(data).success) throw invalid(502);
  } else if (data !== null && !apiFailureMatches(route, data)) {
    throw invalid(502);
  }
  return { response, data };
}

export function watchMailStream(onMail) {
  const source = new EventSource(routes.pushForeground.path);
  source.addEventListener('mail', (event) => {
    try {
      const parsed = foregroundMail.safeParse(JSON.parse(event.data));
      if (parsed.success) void onMail(parsed.data);
    } catch {
      /* Ignore malformed events. */
    }
  });
  return () => source.close();
}
