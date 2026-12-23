// An in-memory overlay, never part of the persisted mail cache. The scope includes
// the session generation; a late response from another session has no effect.
type Observation = { token: symbol; state: 'pending' | 'confirmed' | 'unknown' };
type Proof = { revision: string | null; ids: readonly string[] };
type Thread = { messages: ReadonlyMap<string, Observation>; proof?: Proof };
const empty = new Map<string, Thread>();
let snapshot = empty;
const listeners = new Set<() => void>();
const keyFor = (scope: string, account: string, thread: string) => JSON.stringify([scope, account, thread]);

export const subscribeMailReadProjection = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
export const getMailReadProjection = () => snapshot;

function publish(key: string, value?: Thread) {
  snapshot = new Map(snapshot);
  if (value?.messages.size) snapshot.set(key, value);
  else snapshot.delete(key);
  for (const notify of listeners) notify();
}

export function mailReadObservations(state: typeof snapshot, scope: string, account: string, thread: string) {
  return state.get(keyFor(scope, account, thread))?.messages;
}

export function mailReadSummary<T extends { id: string; unread?: boolean }>(
  state: typeof snapshot, scope: string, account: string, row: T, revision: string | null,
): T {
  const projection = state.get(keyFor(scope, account, row.id));
  const proof = projection?.proof;
  return row.unread && projection && proof && proof.revision === revision &&
    proof.ids.every((id) => projection.messages.has(id)) ? { ...row, unread: false } : row;
}

export function updateMailReadProof(
  scope: string, account: string, thread: string, proof?: Proof,
) {
  const key = keyFor(scope, account, thread);
  const previous = snapshot.get(key);
  if (!previous || (previous.proof?.revision === proof?.revision &&
    previous.proof?.ids.join(',') === proof?.ids.join(','))) return;
  publish(key, { ...previous, proof });
}

export function clearMailReadProjection(scope: string, account: string, thread: string) {
  const key = keyFor(scope, account, thread);
  if (snapshot.has(key)) publish(key);
}

export function beginMailReadProjection(scope: string, account: string, thread: string, id: string) {
  const key = keyFor(scope, account, thread);
  const previous = snapshot.get(key);
  if (previous?.messages.has(id)) return null;
  const token = Symbol();
  const messages = new Map(previous?.messages);
  messages.set(id, { token, state: 'pending' });
  publish(key, { ...previous, messages });
  const settle = (state?: Observation['state']) => {
    const current = snapshot.get(key);
    if (!current || current.messages.get(id)?.token !== token) return false;
    const next = new Map(current.messages);
    if (state) next.set(id, { token, state });
    else next.delete(id);
    publish(key, { ...current, messages: next });
    // Keep a short fence against a GET started before the write was visible.
    // Unknown outcomes are also bounded; then the next authoritative read wins.
    if (state) setTimeout(() => settle(), state === 'confirmed' ? 20_000 : 60_000);
    return true;
  };
  return { settle, isActive: () => snapshot.get(key)?.messages.get(id)?.token === token };
}
