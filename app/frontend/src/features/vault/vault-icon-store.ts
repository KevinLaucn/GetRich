import type { VaultClient } from '@/services/integrations/vaultwarden-session';
import type { IconCache } from './vault-icon-cache';
import { MAX_SEALED, type IconRow } from './worker/icon-snapshot.ts';

const store = 'snapshots';
type Snapshot = { nonce: string; sealed: string };

function validSnapshot(record?: Snapshot): record is Snapshot {
  return typeof record?.nonce === 'string' && !!record.nonce &&
    typeof record.sealed === 'string' && !!record.sealed && record.sealed.length <= MAX_SEALED;
}

function database(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('getrich-vault-icons', 1);
    let expired = false;
    const timer = setTimeout(() => { expired = true; reject(Error()); }, 2500);
    request.onupgradeneeded = () => request.result.createObjectStore(store);
    request.onerror = () => { clearTimeout(timer); reject(Error()); };
    request.onsuccess = () => {
      clearTimeout(timer);
      const db = request.result;
      if (expired) { db.close(); return; }
      db.onversionchange = () => db.close();
      resolve(db);
    };
  });
}

// A valid encrypted snapshot (including an empty one) is the opt-in.
// Deletion is queued synchronously on opt-out, even if the worker is then
// terminated. Old tabs and late network responses cannot recreate consent.
export class VaultIconStore {
  private nonce = '';
  private baseline = '';
  private enabling?: Promise<void>;
  private revision = 0;
  private closed = false;
  private peer?: BroadcastChannel;

  private readonly db: IDBDatabase;
  private readonly key: string;
  private readonly client: VaultClient;
  private constructor(db: IDBDatabase, key: string, client: VaultClient) {
    this.db = db;
    this.key = key;
    this.client = client;
  }

  static async connect(client: VaultClient, owner: string, onDisabled: () => void) {
    const key = await client.rpc<string>('iconScope', owner);
    if (!/^[0-9a-f]{64}$/.test(key)) throw Error();
    const db = await database();
    const cache = new VaultIconStore(db, key, client);
    if (typeof BroadcastChannel !== 'undefined') {
      cache.peer = new BroadcastChannel('getrich-vault-icons');
      cache.peer.onmessage = ({ data }) => {
        if (data === key && !cache.closed) {
          cache.revision++;
          cache.nonce = '';
          cache.baseline = '';
          onDisabled();
        }
      };
    }
    return cache;
  }

  async restore() {
    const revision = this.revision;
    const record = await new Promise<Snapshot | undefined>((resolve, reject) => {
      const request = this.db.transaction(store).objectStore(store).get(this.key);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(Error());
    });
    if (this.closed || this.revision !== revision || !validSnapshot(record)) return null;
    // Remember even an unreadable envelope so an explicit opt-in can replace
    // that exact value. Only authenticated rows can restore consent.
    this.baseline = record.sealed;
    const rows = await this.client.rpc<IconRow[]>('iconOpen', record.sealed);
    if (this.closed || this.revision !== revision) return null;
    this.nonce = record.nonce;
    return rows;
  }

  enable() {
    this.revision++;
    this.nonce = crypto.randomUUID();
    this.enabling = this.write(null, this.nonce);
    return this.enabling;
  }

  async save(cache: IconCache) {
    const revision = this.revision;
    await this.enabling;
    if (this.nonce && revision === this.revision && !this.closed) await this.write(cache, this.nonce);
  }

  private async write(cache: IconCache | null, nonce: string) {
    // nonce identifies consent, not a snapshot version. Compare ciphertext
    // inside the transaction. Crypto must run outside the IDB transaction.
    let expected = this.baseline;
    for (let attempt = 0; attempt < 4; attempt++) {
      const sealed = await this.client.rpc<string>('iconSeal', cache?.rows() ?? []);
      if (this.closed || nonce !== this.nonce) return;
      if (!sealed || sealed.length > MAX_SEALED) throw Error();
      const conflict = await this.commit(nonce, sealed, cache ? expected : null);
      if (this.closed || nonce !== this.nonce) return;
      if (conflict === 'saved') { this.baseline = sealed; return; }
      if (conflict === 'disabled') return;
      if (!cache) {
        // A peer already enabled icons. Join its consent generation and
        // force a verified merge on the first write instead of clearing it.
        this.nonce = conflict.nonce;
        this.baseline = '';
        return;
      }
      const rows = await this.client.rpc<IconRow[]>('iconOpen', conflict.sealed);
      if (this.closed || nonce !== this.nonce) return;
      cache.merge(rows);
      expected = conflict.sealed;
    }
    // Keep the newer persisted snapshot on sustained contention. The next
    // batch can retry from the still-live cache.
  }

  private commit(nonce: string, sealed: string, expected: string | null) {
    type Outcome = 'saved' | 'disabled' | Snapshot;
    return new Promise<Outcome>((resolve, reject) => {
      const tx = this.db.transaction(store, 'readwrite');
      const table = tx.objectStore(store);
      let outcome: Outcome = 'disabled';
      tx.oncomplete = () => resolve(outcome);
      tx.onabort = () => reject(Error());
      const current = table.get(this.key);
      current.onsuccess = () => {
        const record = current.result;
        if (nonce !== this.nonce) return;
        if (expected !== null && (!validSnapshot(record) || record.nonce !== nonce)) return;
        if (validSnapshot(record) && record.sealed !== (expected ?? this.baseline)) {
          outcome = record;
          return;
        }
        table.put({ nonce, sealed }, this.key);
        outcome = 'saved';
      };
    });
  }

  async disable() {
    this.revision++;
    this.nonce = '';
    this.baseline = '';
    await new Promise<void>((resolve, reject) => {
      const tx = this.db.transaction(store, 'readwrite');
      tx.objectStore(store).delete(this.key);
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(Error());
      this.peer?.postMessage(this.key);
    });
  }

  close() {
    this.revision++;
    this.closed = true;
    this.nonce = '';
    this.baseline = '';
    this.peer?.close();
    this.db.close();
  }
}
