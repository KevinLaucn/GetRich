export type MailAuthOutcome =
  | 'connected'
  | 'connected_read_only'
  | 'insufficient_scope'
  | 'expired'
  | 'cancelled'
  | 'failed';

const failureOutcomes = new Set<string>([
  'failed',
  'identity_mismatch',
  'state_mismatch',
  'session_mismatch',
  'email_mismatch',
  'userinfo_failed',
  'profile_failed',
  'profile_invalid',
  'missing_refresh_token',
  'exchange_failed',
  'disabled',
  'missing_configuration',
  'unavailable',
  'storage_error',
  'invalid',
  'login_required',
]);

export function readMailAuthOutcome(search: string): MailAuthOutcome | null {
  const params = new URLSearchParams(search);
  const result = params.get('gmail_oauth') ?? params.get('gmail') ?? params.get('mail');
  if (!result) return null;
  if (
    result === 'connected' ||
    result === 'connected_read_only' ||
    result === 'insufficient_scope' ||
    result === 'expired' ||
    result === 'cancelled'
  ) {
    return result;
  }
  if (result === 'denied') return 'cancelled';
  return failureOutcomes.has(result) ? 'failed' : null;
}

export function clearMailAuthOutcome(url: URL): string {
  const params = new URLSearchParams(url.search);
  params.delete('gmail_oauth');
  params.delete('gmail');
  params.delete('mail');
  const search = params.toString();
  return url.pathname + (search ? '?' + search : '') + url.hash;
}
