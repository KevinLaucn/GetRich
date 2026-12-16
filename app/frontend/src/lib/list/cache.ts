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

/**
 * 过期多页列表的首屏优先重验合并：
 * - 仅替换第一页，不串行重新拉取旧的后续页；
 * - 若第一页下一页游标未变，保留后续页并剔除与新首屏重复的条目；
 * - 若第一页下一页游标已变化，截断失效尾页，后续滚动按新游标继续分页以防漏项或重复。
 */
export function mergeHeadPageIntoInfiniteData<TPage, TItem, TPageParam = unknown>(
  data: InfinitePagesShape<TPage, TPageParam> | undefined,
  freshFirstPage: TPage,
  getItems: (page: TPage) => readonly TItem[],
  setItems: (page: TPage, items: TItem[]) => TPage,
  getItemKey: (item: TItem) => string,
  getNextPageParam: (page: TPage) => TPageParam | null | undefined,
): InfinitePagesShape<TPage, TPageParam> {
  if (!data || data.pages.length <= 1) {
    return {
      pages: [freshFirstPage],
      pageParams: [data?.pageParams[0] ?? (null as TPageParam)],
    };
  }
  const oldFirstCursor = getNextPageParam(data.pages[0]) ?? null;
  const freshFirstCursor = getNextPageParam(freshFirstPage) ?? null;
  if (String(oldFirstCursor ?? '') !== String(freshFirstCursor ?? '')) {
    return {
      pages: [freshFirstPage],
      pageParams: [data.pageParams[0] ?? (null as TPageParam)],
    };
  }
  const headKeys = new Set(getItems(freshFirstPage).map(getItemKey));
  const tailPages = data.pages.slice(1).map((page) => {
    const items = getItems(page);
    const filtered = items.filter((item) => !headKeys.has(getItemKey(item)));
    return filtered.length === items.length ? page : setItems(page, filtered);
  });
  return {
    pages: [freshFirstPage, ...tailPages],
    pageParams: data.pageParams.slice(0, 1 + tailPages.length),
  };
}
