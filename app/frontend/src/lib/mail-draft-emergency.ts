// Session-local crash recovery. Encode the complete identity as a tuple:
// origins, email addresses and provider IDs are not safe delimiter fields.
const prefix = 'getrich-mail-draft-emergency:';

export interface EmergencyDraftIdentity {
  scope: string;
  mailbox: string;
  id: string;
  kind: string;
  thread: string;
  source: string;
}
export function emergencyDraftKey(i: EmergencyDraftIdentity): string {
  return prefix + JSON.stringify([i.scope, i.mailbox, i.id, i.kind, i.thread, i.source]);
}
export function parseEmergencyDraftKey(key: string): EmergencyDraftIdentity | undefined {
  if (!key.startsWith(prefix)) return;
  try {
    const tuple: unknown = JSON.parse(key.slice(prefix.length));
    if (!Array.isArray(tuple) || tuple.length !== 6 ||
        tuple.some((value) => typeof value !== 'string') || !tuple[0] || !tuple[1] || !tuple[2] ||
        !['new', 'reply', 'replyAll', 'forward'].includes(tuple[3])) return;
    const [scope, mailbox, id, kind, thread, source] = tuple as string[];
    return { scope, mailbox, id, kind, thread, source };
  } catch { return; }
}
export function clearEmergencyDrafts(storage: Storage, predicate: (i: EmergencyDraftIdentity) => boolean): void {
  const keys: string[] = [];
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (!key?.startsWith(prefix)) continue;
    const identity = parseEmergencyDraftKey(key);
    if (!identity || predicate(identity)) keys.push(key);
  }
  for (const key of keys) storage.removeItem(key);
}
export interface EmergencyDraftRecord<T> {
  writerId: string;
  seq: number;
  updatedAt: number;
  baseVersion?: number;
  sender: string;
  draft: T;
}
// A newly opened compose may only adopt one unpersisted snapshot for its
// exact source. Never guess between multiple drafts, or replace a DB revision.
export function readEmergencyDraft<T>(storage: Storage, identity: EmergencyDraftIdentity,
  existingId: string | undefined, baseVersion?: number): { key: string; identity: EmergencyDraftIdentity; record: EmergencyDraftRecord<T> } | undefined {
  const candidates: ReturnType<typeof readEmergencyDraft<T>>[] = [];
  for (let n = 0; n < storage.length; n++) {
    const key = storage.key(n);
    if (!key) continue;
    const i = parseEmergencyDraftKey(key);
    if (!i || i.scope !== identity.scope || i.mailbox !== identity.mailbox || i.kind !== identity.kind ||
        i.thread !== identity.thread || i.source !== identity.source || (existingId && i.id !== existingId)) continue;
    try {
      const r = JSON.parse(storage.getItem(key) ?? '') as EmergencyDraftRecord<T>;
      if (!r || typeof r.writerId !== 'string' || !Number.isSafeInteger(r.seq) ||
          !Number.isFinite(r.updatedAt) || typeof r.sender !== 'string' || !r.draft ||
          r.baseVersion !== baseVersion) continue;
      candidates.push({ key, identity: i, record: r });
    } catch { continue; }
  }
  return candidates.length === 1 ? candidates[0] : undefined;
}
