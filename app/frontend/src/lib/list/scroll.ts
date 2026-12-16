import { LIST_DEFAULTS, type ScrollAnchor } from './types.ts';

export class BoundedScrollStore {
  private readonly maxEntries: number;
  private readonly entries = new Map<string, ScrollAnchor>();

  constructor(maxEntries: number = LIST_DEFAULTS.scrollCacheLimit) {
    this.maxEntries = Math.max(1, maxEntries);
  }

  get(scope: string): ScrollAnchor | undefined {
    const found = this.entries.get(scope);
    if (!found) return undefined;
    // Refresh LRU order.
    this.entries.delete(scope);
    this.entries.set(scope, found);
    return found;
  }

  set(scope: string, anchor: ScrollAnchor): void {
    if (this.entries.has(scope)) {
      this.entries.delete(scope);
    } else if (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) {
        this.entries.delete(oldestKey);
      }
    }
    this.entries.set(scope, anchor);
  }

  deleteByPrefix(prefix: string): void {
    for (const key of this.entries.keys()) {
      if (key.startsWith(prefix)) {
        this.entries.delete(key);
      }
    }
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}

export const globalListScrollStore = new BoundedScrollStore(LIST_DEFAULTS.scrollCacheLimit);

export function computeAnchorScrollOffset({
  anchor,
  getAnchorItemTop,
}: {
  anchor: ScrollAnchor | undefined;
  getAnchorItemTop: (anchorKey: string) => number | null;
}): number {
  if (!anchor) return 0;
  if (anchor.anchorKey) {
    const itemTop = getAnchorItemTop(anchor.anchorKey);
    if (itemTop !== null && Number.isFinite(itemTop)) {
      return Math.max(0, itemTop - anchor.anchorOffsetPx);
    }
  }
  return Math.max(0, anchor.scrollOffset);
}
