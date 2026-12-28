import { requestVaultSiteIcons, VAULT_ICON_BATCH_SIZE } from '@/services/http-client';
import { getMemoryCacheScope } from '@/lib/query-client';
import { vaultSiteIconUrl } from './vault-web-url';

const MAX_SESSION_ICONS = 128;
type PendingIcon = { url: URL; resolve: (src: string | null) => void };

/** One unlocked vault owns its icon URLs and request cache. Never persist
 * decrypted website names or use a public icon CDN. Bound work on bulk lists. */
export class VaultSiteIconSession {
  private readonly controller = new AbortController();
  private readonly scope = getMemoryCacheScope();
  private readonly urls = new Set<string>();
  private readonly entries = new Map<string, Promise<string | null>>();
  private readonly pending: PendingIcon[] = [];
  private draining = false;

  constructor(private readonly origin: string) {}

  private current(): boolean {
    return !this.controller.signal.aborted && this.scope === getMemoryCacheScope();
  }

  load(host: string): Promise<string | null> {
    if (!this.current()) return Promise.resolve(null);
    const cached = this.entries.get(host);
    if (cached) return cached;
    const url = vaultSiteIconUrl(this.origin, host);
    if (!url || this.entries.size >= MAX_SESSION_ICONS) return Promise.resolve(null);
    const promise = new Promise<string | null>(resolve => this.pending.push({ url, resolve }));
    this.entries.set(host, promise);
    if (!this.draining) {
      this.draining = true;
      queueMicrotask(() => void this.drain());
    }
    return promise;
  }

  private async drain(): Promise<void> {
    while (this.current() && this.pending.length > 0) {
      const batch = this.pending.splice(0, VAULT_ICON_BATCH_SIZE);
      const blobs = await requestVaultSiteIcons(batch.map(icon => icon.url), this.controller.signal).catch(() => []);
      for (const [index, icon] of batch.entries()) {
        const blob = blobs[index];
        const src = blob && this.current() ? URL.createObjectURL(blob) : null;
        if (src) this.urls.add(src);
        icon.resolve(src);
      }
    }
    for (const icon of this.pending.splice(0)) icon.resolve(null);
    this.draining = false;
  }

  close(): void {
    this.controller.abort();
    for (const icon of this.pending.splice(0)) icon.resolve(null);
    this.entries.clear();
    for (const url of this.urls) URL.revokeObjectURL(url);
    this.urls.clear();
  }
}
