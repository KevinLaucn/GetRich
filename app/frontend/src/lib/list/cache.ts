export interface InfinitePagesShape<TPage, TPageParam = unknown> {
  pages: TPage[];
  pageParams: TPageParam[];
}

export function prependItemInPages<TPage, TItem, TPageParam = unknown>(
  data: InfinitePagesShape<TPage, TPageParam> | undefined,
  item: TItem,
  getItems: (page: TPage) => readonly TItem[],
  setItems: (page: TPage, items: TItem[]) => TPage,
  getItemKey: (item: TItem) => string,
): InfinitePagesShape<TPage, TPageParam> | undefined {
  if (!data || !data.pages.length) return data;
  const targetKey = getItemKey(item);
  const cleanedPages = data.pages.map((page) => {
    const filtered = getItems(page).filter((existing) => getItemKey(existing) !== targetKey);
    return filtered.length === getItems(page).length ? page : setItems(page, filtered);
  });
  const first = cleanedPages[0];
  return {
    ...data,
    pages: [setItems(first, [item, ...getItems(first)]), ...cleanedPages.slice(1)],
  };
}

export function upsertItemInPages<TPage, TItem, TPageParam = unknown>(
  data: InfinitePagesShape<TPage, TPageParam> | undefined,
  item: TItem,
  getItems: (page: TPage) => readonly TItem[],
  setItems: (page: TPage, items: TItem[]) => TPage,
  getItemKey: (item: TItem) => string,
): InfinitePagesShape<TPage, TPageParam> | undefined {
  if (!data || !data.pages.length) return data;
  const targetKey = getItemKey(item);
  let replaced = false;
  const pages = data.pages.map((page) => {
    const items = getItems(page);
    if (!items.some((existing) => getItemKey(existing) === targetKey)) return page;
    replaced = true;
    return setItems(
      page,
      items.map((existing) => (getItemKey(existing) === targetKey ? item : existing)),
    );
  });
  if (replaced) return { ...data, pages };
  const first = pages[0];
  return {
    ...data,
    pages: [setItems(first, [item, ...getItems(first)]), ...pages.slice(1)],
  };
}

export function updateItemInPages<TPage, TItem, TPageParam = unknown>(
  data: InfinitePagesShape<TPage, TPageParam> | undefined,
  key: string,
  transform: (item: TItem) => TItem | TItem[] | null | undefined,
  getItems: (page: TPage) => readonly TItem[],
  setItems: (page: TPage, items: TItem[]) => TPage,
  getItemKey: (item: TItem) => string,
): InfinitePagesShape<TPage, TPageParam> | undefined {
  if (!data) return data;
  return {
    ...data,
    pages: data.pages.map((page) =>
      setItems(
        page,
        getItems(page).flatMap((item) =>
          getItemKey(item) === key ? (transform(item) ?? []) : item,
        ),
      ),
    ),
  };
}

export function batchUpdateItemsInPages<TPage, TItem, TPageParam = unknown>(
  data: InfinitePagesShape<TPage, TPageParam> | undefined,
  keys: ReadonlySet<string>,
  transform: (item: TItem) => TItem | TItem[] | null | undefined,
  getItems: (page: TPage) => readonly TItem[],
  setItems: (page: TPage, items: TItem[]) => TPage,
  getItemKey: (item: TItem) => string,
): InfinitePagesShape<TPage, TPageParam> | undefined {
  if (!data || !keys.size) return data;
  return {
    ...data,
    pages: data.pages.map((page) =>
      setItems(
        page,
        getItems(page).flatMap((item) =>
          keys.has(getItemKey(item)) ? (transform(item) ?? []) : item,
        ),
      ),
    ),
  };
}

export function removeItemsInPages<TPage, TItem, TPageParam = unknown>(
  data: InfinitePagesShape<TPage, TPageParam> | undefined,
  keys: ReadonlySet<string>,
  getItems: (page: TPage) => readonly TItem[],
  setItems: (page: TPage, items: TItem[]) => TPage,
  getItemKey: (item: TItem) => string,
): InfinitePagesShape<TPage, TPageParam> | undefined {
  return batchUpdateItemsInPages(data, keys, () => null, getItems, setItems, getItemKey);
}

export function restoreItemInPages<TPage, TItem, TPageParam = unknown>(
  data: InfinitePagesShape<TPage, TPageParam> | undefined,
  item: TItem,
  index: number,
  getItems: (page: TPage) => readonly TItem[],
  setItems: (page: TPage, items: TItem[]) => TPage,
  getItemKey: (item: TItem) => string,
): InfinitePagesShape<TPage, TPageParam> | undefined {
  if (!data || !data.pages.length) return data;
  const targetKey = getItemKey(item);
  if (data.pages.some((page) => getItems(page).some((existing) => getItemKey(existing) === targetKey))) {
    return data;
  }
  // The snapshot index comes from flattenPages, where only the first occurrence
  // of each key contributes a position. Insert before the next distinct row.
  const seen = new Set<string>();
  const pages = data.pages.slice();
  for (const [pageIndex, page] of pages.entries()) {
    const items = getItems(page);
    const offset = items.findIndex((entry) => {
      const key = getItemKey(entry);
      if (seen.has(key)) return false;
      if (seen.size >= index) return true;
      seen.add(key);
      return false;
    });
    if (offset < 0 && pageIndex < pages.length - 1) continue;
    const restored = [...items];
    restored.splice(offset < 0 ? items.length : offset, 0, item);
    pages[pageIndex] = setItems(page, restored);
    break;
  }
  return { ...data, pages };
}
