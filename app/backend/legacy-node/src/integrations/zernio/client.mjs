function providerFailure(status) {
  if (status === 401) return 'invalid_key';
  if (status === 403) return 'insufficient_access';
  if (status === 402) return 'billing_required';
  if (status === 429) return 'rate_limited';
  return 'unavailable';
}

export function createZernioClient({ apiKey, fetchImpl = globalThis.fetch }) {
  if (!apiKey) throw new TypeError('Zernio API key is required.');
  let sdk;
  const getSdk = () =>
    (sdk ??= import('@zernio/node').then(
      ({ default: Zernio }) =>
        new Zernio({
          apiKey,
          v2: { baseURL: 'https://api.zernio.com/v2', timeout: 8_000, maxRetries: 0 },
          fetch: (input, init) => fetchImpl(new Request(input, { ...init, redirect: 'error' })),
        }),
    ));
  return {
    async checkConnection() {
      try {
        const sdk = await getSdk();
        const signal = AbortSignal.timeout(8_000);
        const accounts = new Map();
        const seenCursors = new Set();
        let cursor;
        for (;;) {
          const { data, pagination } = await sdk.v2.accounts.listAccounts({
            query: { limit: 100, ...(cursor ? { cursor } : {}) },
            signal,
          });
          if (!Array.isArray(data) || typeof pagination?.hasMore !== 'boolean') {
            return { state: 'unavailable' };
          }
          for (const { id, status } of data) {
            if (!id || !['connected', 'disconnected', 'parked'].includes(status)) {
              return { state: 'unavailable' };
            }
            accounts.set(id, status);
          }
          if (!pagination.hasMore) break;
          cursor = pagination.nextCursor;
          if (typeof cursor !== 'string' || !cursor || seenCursors.has(cursor)) {
            return { state: 'unavailable' };
          }
          seenCursors.add(cursor);
        }
        const counts = { connected: 0, disconnected: 0, parked: 0 };
        for (const status of accounts.values()) counts[status]++;
        return {
          state: 'verified',
          accountCount: accounts.size,
          connectedCount: counts.connected,
          reconnectCount: counts.disconnected,
          parkedCount: counts.parked,
        };
      } catch (error) {
        return { state: providerFailure(error?.status) };
      }
    },
    // Internal building block only. No web route, publish flags, or automatic write retries.
    async createDraft({ content, platforms = [], idempotencyKey }) {
      if (
        typeof content !== 'string' ||
        !content.trim() ||
        !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(idempotencyKey ?? '') ||
        !Array.isArray(platforms) ||
        platforms.some(
          (target) =>
            !/^[a-z][a-z0-9]{0,49}$/.test(target?.platform ?? '') ||
            !/^[a-f0-9]{24}$/i.test(target?.accountId ?? ''),
        )
      ) {
        throw new TypeError('Invalid draft input.');
      }
      const post = await getSdk()
        .then((sdk) =>
          sdk.v2.posts.createPost({
            idempotencyKey,
            body: {
              content,
              ...(platforms.length
                ? {
                    platforms: platforms.map(({ platform, accountId }) => ({
                      platform,
                      accountId,
                    })),
                  }
                : {}),
              isDraft: true,
            },
          }),
        )
        .catch(() => null);
      if (typeof post?.id !== 'string' || !post.id || post.status !== 'draft') {
        return { state: 'unconfirmed' };
      }
      return { state: 'draft', id: post.id };
    },
  };
}
