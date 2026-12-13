const authOutcomes = new Set(['connected', 'expired', 'cancelled', 'failed']);

export const savedNylasVerification = { config: 'valid', provider: 'verified' };

export function nylasSetupMode(isLocalNylas, localState, local) {
  if (!isLocalNylas) return 'manual';
  if (localState === 'loading') return 'loading';
  if (localState === 'failed' || !local) return 'unavailable';
  return local.managed === true ? 'managed' : 'manual';
}

export function matchesNylasConfiguration(draft, configured) {
  return (
    !!configured &&
    !draft.apiKey.trim() &&
    draft.name.trim() === configured.name &&
    draft.region === configured.region
  );
}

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

export function hasAuthorizedNylasMailbox(configured) {
  return !!configured?.accounts?.length;
}
