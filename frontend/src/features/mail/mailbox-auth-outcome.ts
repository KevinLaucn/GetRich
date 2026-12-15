export type NylasAuthOutcome = 'connected' | 'expired' | 'cancelled' | 'failed';

const authOutcomes = new Set<string>(['connected', 'expired', 'cancelled', 'failed']);

export function readNylasAuthOutcome(search: string): NylasAuthOutcome | null {
  const result = new URLSearchParams(search).get('nylas');
  return result && authOutcomes.has(result) ? (result as NylasAuthOutcome) : null;
}

export function clearNylasAuthOutcome(url: URL): string {
  const params = new URLSearchParams(url.search);
  params.delete('nylas');
  const search = params.toString();
  return url.pathname + (search ? '?' + search : '') + url.hash;
}
