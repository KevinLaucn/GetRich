const apiBase = 'https://api.frankfurter.dev/v2';
const timeoutMs = 8_000;

export async function fetchFrankfurterRates({ base, quotes, signal, fetchImpl = globalThis.fetch }) {
  const query = new URLSearchParams({ base, quotes: quotes.join(',') });
  const response = await fetchImpl(apiBase + '/rates?' + query, {
    headers: { Accept: 'application/json' },
    cache: 'no-store',
    redirect: 'error',
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error('Frankfurter HTTP ' + response.status);
  return response.json();
}
