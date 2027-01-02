import { cachePolicies, subscribeCacheScope } from '@/lib/query-client';
import { maxChatMessageBytes } from './chat-attachments';

// Only the exact attachment object retained by the current history query can
// reuse its preview. A new response after eviction cannot resurrect a blob by ID.
const images = new Map<object, { key: string; blob: Blob; expires: number; timer: ReturnType<typeof setTimeout> }>();
let bytes = 0;

export function discardChatImage(source?: object) {
  if (!source) return;
  const item = images.get(source);
  if (!item) return;
  clearTimeout(item.timer);
  images.delete(source);
  bytes -= item.blob.size;
}

const clear = () => images.forEach((_, source) => discardChatImage(source));
const unsubscribe = subscribeCacheScope(clear);
if (import.meta.hot) import.meta.hot.dispose(() => { unsubscribe(); clear(); });

export function readChatImage(source: object | undefined, key: string) {
  const item = source && images.get(source);
  if (!source || !item || item.key !== key) return;
  if (Date.now() >= item.expires) return discardChatImage(source);
  images.delete(source);
  images.set(source, item);
  return item.blob;
}

export function rememberChatImage(source: object, key: string, blob: Blob) {
  if (blob.size > maxChatMessageBytes) return;
  discardChatImage(source);
  for (const oldest of images.keys()) {
    if (images.size < 32 && bytes + blob.size <= maxChatMessageBytes) break;
    discardChatImage(oldest);
  }
  bytes += blob.size;
  const ttl = cachePolicies.socialHistory.staleTime;
  const timer = setTimeout(() => discardChatImage(source), ttl);
  images.set(source, { key, blob, timer, expires: Date.now() + ttl });
}
