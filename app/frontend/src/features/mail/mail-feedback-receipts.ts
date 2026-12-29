// Terminal receipts can arrive after a transient local card has disappeared.
// Keep only job identifiers, scoped to this session and never persisted.
const lifetimeMs = 120_000;
const maxReceipts = 512;
const receipts = new Map<string, number>();
const jobCard = /^mail-(?:mutation|outbox):[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
let currentScope: string | undefined;

export function hasMailFeedback(id: string, scope: string): boolean {
  if (scope !== currentScope) return false;
  const until = receipts.get(id);
  if (until === undefined) return false;
  if (until > Date.now()) return true;
  receipts.delete(id);
  return false;
}

export function markMailFeedback(id: string, scope: string): void {
  if (!jobCard.test(id)) return;
  if (scope !== currentScope) {
    currentScope = scope;
    receipts.clear();
  }
  receipts.delete(id);
  receipts.set(id, Date.now() + lifetimeMs);
  if (receipts.size > maxReceipts) receipts.delete(receipts.keys().next().value!);
}
