/** A cursor chain belongs to one scoped query, never to the whole inbox. */
export interface ChatPageProgress {
  cursor: string | null;
  seenCursors: readonly string[];
  loadedOlder: boolean;
}

export const initialChatPage: ChatPageProgress = { cursor: null, seenCursors: [], loadedOlder: false };

export function canAppendHistory<T extends ChatPageProgress>(
  base: T,
  state: { data: T | undefined; isInvalidated: boolean },
) {
  // setQueryData clears isInvalidated even if a newer head is still loading.
  return state.data === base && !state.isInvalidated;
}

export interface ChatPageResult<T> {
  first: T;
  page: T;
  progress: ChatPageProgress;
}

type ChatPage = { nextCursor?: string | null } & (
  | { items: readonly unknown[]; hasMore: boolean }
  | { messages: readonly unknown[] }
);

/** A provider page can be empty after filtering hidden or unsupported rows.
 * Follow a bounded number of advancing cursors per action. A longer gap keeps
 * its continuation available to the reader. Never retry a failed request here.
 */
export async function readChatPage<T extends ChatPage>(
  read: (cursor?: string) => Promise<T>,
  previous?: ChatPageProgress,
): Promise<ChatPageResult<T>> {
  let cursor = previous?.cursor ?? undefined;
  const seen = new Set(previous?.seenCursors);
  let first: T | undefined;
  for (let count = 1; ; count++) {
    if (cursor) seen.add(cursor);
    const page = await read(cursor);
    first ??= page;
    const more = 'items' in page ? page.hasMore : page.nextCursor != null;
    const next = more ? page.nextCursor : null;
    if (more && (!next || seen.has(next))) {
      throw Object.assign(new Error('Chat page cursor did not advance'), { code: 'inbox_page_changed', status: 409 });
    }
    const rows = 'items' in page ? page.items : page.messages;
    if (!next || rows.length || count >= 3) {
      // The head owns read counts and the reply window even when it is empty.
      return {
        first, page,
        progress: { cursor: next ?? null, seenCursors: [...seen], loadedOlder: Boolean(previous) },
      };
    }
    cursor = next;
  }
}
