import { MAX_ENCODED, MAX_FAILURES, MAX_ICONS, type IconRow } from './worker/icon-snapshot.ts';
import { vaultSiteIconUrl } from './vault-web-url.ts';

const lifetime = 7 * 24 * 60 * 60_000;
const backoff = 5 * 60_000;

export class IconCache {
  private icons = new Map<string, IconRow>();
  private misses = new Map<string, IconRow>();
  private size = 0;
  private readonly origin: string;
  onPeerUpdate?: (host: string, png: string) => void;

  constructor(origin: string, rows: IconRow[], now = Date.now()) {
    this.origin = origin;
    for (const row of rows) {
      const [host, time, png, retry] = row;
      if (!vaultSiteIconUrl(origin, host) || time > now || retry > now + backoff) continue;
      if (png || retry > now) this.insert(row);
    }
  }

  // Resolve duplicates before applying limits. Evicting during the merge
  // would let older rows re-enter and displace both windows' fresh icons.
  merge(rows: IconRow[], now = Date.now()) {
    const merged = new Map(this.rows().map(row => [row[0], row]));
    const changed = new Set<string>();
    for (const row of new IconCache(this.origin, rows, now).rows()) {
      const [host, time, png, retry] = row;
      const local = merged.get(host);
      if (local?.[2] && !png) continue;
      if (local && !!local[2] === !!png) {
        if (local[1] > time || (local[1] === time && local[3] >= retry)) continue;
      }
      merged.set(host, row);
      changed.add(host);
    }
    this.clear();
    const updatedAt = (row: IconRow) => row[2] ? row[1] : row[3] - backoff;
    for (const row of [...merged.values()].sort((a, b) => updatedAt(a) - updatedAt(b))) this.insert(row);
    for (const host of changed) {
      const row = this.icons.get(host) ?? this.misses.get(host);
      if (row) this.onPeerUpdate?.(host, row[2]);
    }
  }

  private insert(row: IconRow) {
    const [host, , png] = row;
    this.misses.delete(host);
    if (!png) {
      this.misses.set(host, row);
      if (this.misses.size > MAX_FAILURES) this.misses.delete(this.misses.keys().next().value!);
      return;
    }
    this.size += png.length - (this.icons.get(host)?.[2].length ?? 0);
    this.icons.delete(host);
    this.icons.set(host, row);
    while (this.icons.size > MAX_ICONS || this.size > MAX_ENCODED) {
      const first = this.icons.values().next().value!;
      this.size -= first[2].length;
      this.icons.delete(first[0]);
    }
  }

  read(host: string, now = Date.now()) {
    const row = this.icons.get(host) ?? this.misses.get(host);
    if (row) this.insert(row);
    return { png: row?.[2], due: !row || (row[3] <= now && (!row[2] || row[1] + lifetime <= now)) };
  }

  update(host: string, png: string | null, now = Date.now()) {
    const old = this.icons.get(host);
    if (png) this.insert([host, now, png, 0]);
    else this.insert([host, old?.[1] ?? 0, old?.[2] ?? '', now + backoff]);
  }

  rows() { return [...this.icons.values(), ...this.misses.values()]; }
  clear() { this.icons.clear(); this.misses.clear(); this.size = 0; }
}
