import { setTimeout as wait } from 'node:timers/promises';

// CDP's navigation response is not a document-ready signal. In particular the
// previous page can still match assertions, or the new parser can have no body.
// Wait for a new document identity and parsed DOM before evaluating its UI.
export const isNavigationContextError = error => /Inspected target navigated or closed|Execution context was destroyed|Cannot find context with specified id|Cannot find default execution context/.test(String(error));

export async function navigateDocument(call, evaluate, url, { timeoutMs = 20_000, pollMs = 50 } = {}) {
  const previous = await evaluate('performance.timeOrigin');
  const result = url ? await call('Page.navigate', { url }) : await call('Page.reload');
  if (result?.errorText) throw Error(`Navigation failed: ${result.errorText}`);
  const deadline = performance.now() + timeoutMs;
  const ready = `performance.timeOrigin !== ${JSON.stringify(previous)} && document.readyState !== 'loading' && document.body !== null`;
  while (performance.now() < deadline) {
    try {
      if (await evaluate(ready)) return;
    } catch (error) {
      if (!isNavigationContextError(error)) throw error;
    }
    await wait(Math.min(pollMs, Math.max(1, deadline - performance.now())));
  }
  throw Error(`New document did not become ready within ${timeoutMs}ms: ${url ?? 'reload'}`);
}
