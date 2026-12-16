import { useCallback, useEffect, useState } from 'react';
import {
  nextFocusedKeyAfterDelete,
  selectAllKeys,
  selectRangeSelection,
  toggleMultiSelection,
  toggleSingleSelection,
} from '@/lib/list';

export function useListSelection(orderedKeys: readonly string[], scopeKey?: string) {
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => new Set());
  const [anchorKey, setAnchorKey] = useState<string | null>(null);

  useEffect(() => {
    if (scopeKey === undefined) return;
    setSelectedKeys(new Set());
    setAnchorKey(null);
  }, [scopeKey]);

  const select = useCallback(
    (
      key: string,
      modifiers?: { shiftKey?: boolean; metaKey?: boolean; ctrlKey?: boolean },
    ) => {
      if (modifiers?.shiftKey) {
        setSelectedKeys(selectRangeSelection(orderedKeys, anchorKey, key));
        return;
      }
      if (modifiers?.metaKey || modifiers?.ctrlKey) {
        setSelectedKeys((current) => toggleMultiSelection(current, key));
        setAnchorKey(key);
        return;
      }
      setSelectedKeys(toggleSingleSelection(key));
      setAnchorKey(key);
    },
    [anchorKey, orderedKeys],
  );

  const selectAll = useCallback(() => {
    setSelectedKeys(selectAllKeys(orderedKeys));
  }, [orderedKeys]);

  const clearSelection = useCallback(() => {
    setSelectedKeys(new Set());
    setAnchorKey(null);
  }, []);

  const pruneAfterDelete = useCallback(
    (deletedKeys: ReadonlySet<string>, focusedKey: string | null) => {
      setSelectedKeys((current) => {
        const next = new Set(current);
        for (const k of deletedKeys) next.delete(k);
        return next;
      });
      return nextFocusedKeyAfterDelete(orderedKeys, deletedKeys, focusedKey);
    },
    [orderedKeys],
  );

  return {
    selectedKeys,
    setSelectedKeys,
    anchorKey,
    select,
    selectAll,
    clearSelection,
    pruneAfterDelete,
  };
}
