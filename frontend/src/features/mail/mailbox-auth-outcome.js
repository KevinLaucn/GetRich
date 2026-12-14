const authOutcomes = new Set(['connected', 'expired', 'cancelled', 'failed']);

export function readNylasAuthOutcome(search) {
  const result = new URLSearchParams(search).get('nylas');
  return authOutcomes.has(result) ? result : null;
}

export function clearNylasAuthOutcome(url) {
  const params = new URLSearchParams(url.search);
  params.delete('nylas');
  const search = params.toString();
  return url.pathname + (search ? '?' + search : '') + url.hash;
}
