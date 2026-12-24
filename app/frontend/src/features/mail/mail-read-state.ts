type UnreadMessage = { id: string; unread?: boolean | null };

// A visible message acknowledgment is never itself proof that the whole
// conversation is read. Leave the list to authoritative refetch on partial data.
export function canClearThreadUnread(
  messages: readonly UnreadMessage[],
  acknowledgedId: string,
  complete: boolean,
): boolean {
  return complete && messages.some(({ id }) => id === acknowledgedId) &&
    messages.every(({ id, unread }) => id === acknowledgedId || unread === false);
}

export function isTransientReadAckFailure(error: unknown): boolean {
  const { code, status } = (error as { code?: string; status?: number } | null) ?? {};
  if (code === 'mail_mutation_pending' || code === 'mail_mutation_partial') return false;
  if (code === 'provider_rejected' || code === 'provider_limit' || code === 'provider_auth') return false;
  // Tauri's network bridge rejects with the string from NetworkError::Request.
  const desktopNetworkFailure = typeof error === 'string' && error.startsWith('请求失败: ');
  return code === 'provider_unavailable' || desktopNetworkFailure ||
    error instanceof TypeError || [0, 408, 500, 502, 503, 504].includes(status ?? -1);
}

export const readAckRetryCooldownMs = 15_000;

// DOM mutation, query rerender and IntersectionObserver alone do not reopen a
// failed request. The next user/network signal is required after the cooldown.
export function canRearmReadAck(retryAt: number | undefined, eventType?: string, now = Date.now()): boolean {
  if (retryAt === undefined) return true;
  if (eventType === 'online') return true;
  return now >= retryAt && ['scroll', 'focus', 'visibilitychange'].includes(eventType ?? '');
}

export async function acknowledgeVisibleMessage(
  request: () => Promise<unknown>,
  isCurrent: () => boolean,
  waitToRetry: () => Promise<void> = () => new Promise((resolve) => setTimeout(resolve, 750)),
): Promise<boolean> {
  if (!isCurrent()) return false;
  try {
    await request();
  } catch (error) {
    // Setting unread=false for the same opaque message is idempotent. Do not
    // retry permissions, invalid messages, or provider rate limits.
    if (!isTransientReadAckFailure(error)) throw error;
    await waitToRetry();
    if (!isCurrent()) return false;
    await request();
  }
  return true;
}
