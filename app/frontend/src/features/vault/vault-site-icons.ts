import { requestVaultSiteIcons, VAULT_ICON_BATCH_SIZE } from '@/services/http-client';
import { getMemoryCacheScope, subscribeCacheScope } from '@/lib/query-client';
import { vaultSiteIconUrl } from './vault-web-url';
import { IconCache } from './vault-icon-cache';
import type { IconRow } from './worker/icon-snapshot';
import type { VaultIconStore } from './vault-icon-store';

type Listener = (src: string | null) => void;
type Visible = { listeners: Set<Listener>; src?: string };

// Persist only a small raster image, never SVG markup or source metadata.
async function raster(blob: Blob, signal: AbortSignal): Promise<string | null> {
  const image = new Image();
  const src = URL.createObjectURL(blob);
  const cancel = () => { image.removeAttribute('src'); URL.revokeObjectURL(src); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    image.src = src;
    await image.decode();
    const w = image.naturalWidth, h = image.naturalHeight;
    if (signal.aborted || !w || !h || w > 4096 || h > 4096) return null;
    const canvas = document.createElement('canvas');
    const scale = Math.min(1, 64 / Math.max(w, h));
    canvas.width = Math.max(1, Math.round(w * scale));
    canvas.height = Math.max(1, Math.round(h * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/png').split(',')[1] || null;
  } catch { return null; }
  finally { signal.removeEventListener('abort', cancel); cancel(); }
}

export class VaultSiteIconSession {
  private readonly controller = new AbortController();
  private readonly scope = getMemoryCacheScope();
  private readonly visible = new Map<string, Visible>();
  private readonly pending = new Map<string, URL>();
  private readonly inflight = new Set<string>();
  private readonly cache: IconCache;
  private readonly detach: () => void;
  private draining = false;
  private accessEpoch = 0;
  private request?: AbortController;
  private retry?: ReturnType<typeof setTimeout>;

  constructor(private readonly origin: string, private readonly store: VaultIconStore | null, rows: IconRow[],
    private readonly authorize: (revalidate: boolean) => Promise<void>) {
    this.cache = new IconCache(origin, rows);
    this.cache.onPeerUpdate = (host, png) => {
      const entry = this.visible.get(host);
      if (!entry || !this.current()) return;
      if (png) this.show(entry, png);
      if (!this.cache.read(host).due) this.pending.delete(host);
    };
    this.detach = subscribeCacheScope(() => { if (!this.current()) this.close(); });
    const { signal } = this.controller;
    window.addEventListener('online', this.accessChanged, { signal });
    window.addEventListener('offline', this.accessChanged, { signal });
    document.addEventListener('visibilitychange', this.accessChanged, { signal });
  }

  private current() {
    return !this.controller.signal.aborted && this.scope === getMemoryCacheScope();
  }

  private show(entry: Visible, png: string) {
    const bytes = Uint8Array.from(atob(png), c => c.charCodeAt(0));
    if (entry.src) URL.revokeObjectURL(entry.src);
    entry.src = URL.createObjectURL(new Blob([bytes], { type: 'image/png' }));
    for (const notify of entry.listeners) notify(entry.src);
  }

  subscribe(host: string, notify: Listener) {
    if (!this.current() || !vaultSiteIconUrl(this.origin, host)) return () => {};
    let entry = this.visible.get(host);
    if (!entry) {
      entry = { listeners: new Set() };
      this.visible.set(host, entry);
      const { png } = this.cache.read(host);
      if (png) this.show(entry, png);
      this.schedule(host);
    }
    entry.listeners.add(notify);
    if (entry.src) notify(entry.src);
    return () => {
      if (!entry.listeners.delete(notify) || entry.listeners.size) return;
      if (entry.src) URL.revokeObjectURL(entry.src);
      this.pending.delete(host);
      this.visible.delete(host);
    };
  }

  private refresh = () => {
    for (const host of this.visible.keys()) this.schedule(host);
  };

  private accessChanged = () => {
    this.accessEpoch++;
    this.request?.abort();
    if (!document.hidden && navigator.onLine) this.refresh();
  };

  private schedule(host: string) {
    if (!this.current() || document.hidden || !navigator.onLine || this.inflight.has(host)) return;
    if (!this.cache.read(host).due) {
      this.scheduleRetry();
      return;
    }
    const url = vaultSiteIconUrl(this.origin, host);
    if (!url) return;
    this.pending.set(host, url);
    if (!this.draining) {
      this.draining = true;
      queueMicrotask(() => void this.drain());
    }
  }

  private scheduleRetry() {
    if (!this.retry) this.retry = setTimeout(() => {
      this.retry = undefined;
      this.refresh();
    }, 60_000);
  }

  private async drain() {
    const { signal } = this.controller;
    let authorizedEpoch = -1;
    while (this.current() && !document.hidden && navigator.onLine && this.pending.size) {
      // The previous batch or the check itself may span a background/online
      // transition. Only reuse authorization within an uninterrupted drain.
      const epoch = this.accessEpoch;
      try { await this.authorize(authorizedEpoch !== epoch); }
      catch { this.close(); return; }
      if (epoch !== this.accessEpoch) continue;
      if (!this.current() || document.hidden || !navigator.onLine || !this.pending.size) break;
      authorizedEpoch = epoch;
      const batch = Array.from(this.pending).slice(0, VAULT_ICON_BATCH_SIZE);
      for (const [host] of batch) { this.pending.delete(host); this.inflight.add(host); }
      // A desktop ticket may still be awaiting IPC when visibility changes.
      const request = this.request = new AbortController();
      const blobs = await requestVaultSiteIcons(batch.map(([, url]) => url), request.signal).catch(() => []);
      this.request = undefined;
      if (!this.current()) return;
      if (request.signal.aborted) {
        for (const [host] of batch) {
          this.inflight.delete(host);
          if (this.visible.has(host)) this.schedule(host);
        }
        continue;
      }
      await Promise.all(batch.map(async ([host], i) => {
        const png = blobs[i] ? await raster(blobs[i]!, signal) : null;
        if (!this.current()) return;
        this.inflight.delete(host);
        if (!png && !navigator.onLine) return;
        this.cache.update(host, png);
        const entry = this.visible.get(host);
        if (png && entry) this.show(entry, png);
        if (!png) this.scheduleRetry();
      }));
      if (this.current() && this.store) await this.store.save(this.cache).catch(() => {});
    }
    this.draining = false;
  }

  close() {
    this.controller.abort();
    this.request?.abort();
    clearTimeout(this.retry);
    this.detach();
    for (const entry of this.visible.values()) {
      if (entry.src) URL.revokeObjectURL(entry.src);
      for (const notify of entry.listeners) notify(null);
    }
    this.visible.clear();
    this.pending.clear();
    this.inflight.clear();
    this.cache.clear();
  }
}
