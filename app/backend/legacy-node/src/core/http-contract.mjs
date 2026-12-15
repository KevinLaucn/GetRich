import { apiFailureMatches, parseQuery } from '../../../../contracts/http/routes.mjs';

export function queryMatches(route, url) {
  return route && (route.transport === 'redirect' || parseQuery(route, url.searchParams).success);
}

export function contractResponder(route, res, headers = {}) {
  return (status, body, extraHeaders = {}) => {
    // Shape violations are programmer errors; avoid logging credential/mail values or external error text.
    if (
      status >= 200 &&
      status < 300 &&
      (!route || route.transport !== 'json' || !route.response.safeParse(body).success)
    ) {
      console.error(
        'Invalid HTTP response contract:',
        route?.method,
        route?.path ?? 'unregistered',
      );
      status = 500;
      body = { error: 'invalid_response' };
      extraHeaders = {};
    } else if (status >= 400 && !apiFailureMatches(route, body)) {
      status = 500;
      body = { error: 'invalid_response' };
      extraHeaders = {};
    }
    return res
      .writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        ...headers,
        ...extraHeaders,
      })
      .end(JSON.stringify(body));
  };
}
