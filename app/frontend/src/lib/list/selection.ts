export function toggleSingleSelection(key: string): Set<string> {
  return new Set([key]);
}

export function toggleMultiSelection(current: ReadonlySet<string>, key: string): Set<string> {
  const next = new Set(current);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
}

export function selectRangeSelection(
  orderedKeys: readonly string[],
  anchorKey: string | null,
  targetKey: string,
): Set<string> {
  const targetIndex = orderedKeys.indexOf(targetKey);
  if (targetIndex < 0) return new Set();
  const anchorIndex = anchorKey ? orderedKeys.indexOf(anchorKey) : -1;
  if (anchorIndex < 0) return new Set([targetKey]);
  const start = Math.min(anchorIndex, targetIndex);
  const end = Math.max(anchorIndex, targetIndex);
  return new Set(orderedKeys.slice(start, end + 1));
}

export function selectAllKeys(orderedKeys: readonly string[]): Set<string> {
  return new Set(orderedKeys);
}

export function nextFocusedKeyAfterDelete(
  orderedKeys: readonly string[],
  deletedKeys: ReadonlySet<string>,
  currentFocusedKey: string | null,
): string | null {
  const remaining = orderedKeys.filter((key) => !deletedKeys.has(key));
  if (!remaining.length) return null;
  if (currentFocusedKey && !deletedKeys.has(currentFocusedKey)) {
    return currentFocusedKey;
  }
  const currentIndex = currentFocusedKey ? orderedKeys.indexOf(currentFocusedKey) : -1;
  if (currentIndex < 0) return remaining[0] ?? null;
  for (let i = currentIndex + 1; i < orderedKeys.length; i++) {
    const candidate = orderedKeys[i];
    if (!deletedKeys.has(candidate)) return candidate;
  }
  for (let i = currentIndex - 1; i >= 0; i--) {
    const candidate = orderedKeys[i];
    if (!deletedKeys.has(candidate)) return candidate;
  }
  return remaining[0] ?? null;
}
