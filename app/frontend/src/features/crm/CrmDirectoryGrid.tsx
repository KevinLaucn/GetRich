import { createPortal } from 'react-dom';
import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { getUiViewState, setUiViewState } from '@/lib/query-client';
import {
  useTable,
  type ColumnDef,
  type PaginationState,
  type RowSelectionState,
  type SortingState,
  type TableFeatures,
} from '@tanstack/react-table';
import { DataGrid, dataGridFeatures } from '@/components/reui/data-grid/data-grid';
import { DataGridTable } from '@/components/reui/data-grid/data-grid-table';
import { DataGridPagination } from '@/components/reui/data-grid/data-grid-pagination';
import { DataGridColumnVisibility } from '@/components/reui/data-grid/data-grid-column-visibility';
import { Filters } from '@/components/reui/filters/filters';
import { createFilterQuery, countFilterRules } from '@/components/reui/filters/filters-query';
import { Button } from '@/components/ui/button';
import { Separator } from '@/components/ui/separator';
import { TooltipProvider } from '@/components/ui/tooltip';
import { FilterIcon, Columns3Icon, FilterXIcon } from 'lucide-react';
import { CrmGridSurface } from './CrmGridSurface';
import { crmGridI18n, crmFilterLabels, crmOperatorLabels } from './crm-grid-labels';
import { CrmBulkActions, type CrmBulkField, type CrmBulkFieldId } from './CrmBulkActions';
import type { CrmFilterNode } from './crm-filters';

export interface CrmFilterField {
  id: string;
  label: string;
  type: 'text' | 'select' | 'number';
  placeholder?: string;
  searchable?: boolean;
  options?: Array<{ value: string; label: string }>;
}

const defaultQuery = () => createFilterQuery() as unknown as CrmFilterNode;

export interface CrmDirectoryGridProps<TData extends { id: string }> {
  rows: TData[];
  columns: readonly ColumnDef<TableFeatures, TData, unknown>[];
  fields: CrmFilterField[];
  search: ReactNode;
  toolbarHost: HTMLDivElement | null;
  compactPagination: boolean;
  filterKey: string;
  loading?: boolean;
  stateKey?: string;
  defaultColumnVisibility?: Record<string, boolean>;
  onView?: (row: TData) => void;
  onBulk: (ids: string[], field: CrmBulkFieldId, value: string | null) => void;
  bulkFields: CrmBulkField[];
  matchesFilter?: (row: TData, query: CrmFilterNode) => boolean | null;
}

// The directory layout receives its data and business actions through props.
export function CrmDirectoryGrid<TData extends { id: string }>({
  rows,
  columns,
  fields,
  search,
  toolbarHost,
  compactPagination,
  filterKey,
  loading = false,
  stateKey = 'crm:default',
  defaultColumnVisibility = {},
  onView,
  onBulk,
  bulkFields,
  matchesFilter,
}: CrmDirectoryGridProps<TData>) {
  const [pagination, setPagination] = useState<PaginationState>(() =>
    getUiViewState<PaginationState>(`${stateKey}:pagination`, { pageIndex: 0, pageSize: 10 }),
  );
  const [sorting, setSorting] = useState<SortingState>(() =>
    getUiViewState<SortingState>(`${stateKey}:sorting`, []),
  );
  const [rowSelection, setRowSelection] = useState<RowSelectionState>({});
  const [columnVisibility, setColumnVisibility] = useState<Record<string, boolean>>(() =>
    getUiViewState<Record<string, boolean>>(`${stateKey}:visibility`, defaultColumnVisibility),
  );
  const [query, setQuery] = useState<CrmFilterNode>(() =>
    getUiViewState<CrmFilterNode>(`${stateKey}:filter`, defaultQuery()),
  );
  const [error, setError] = useState('');
  const previousFilter = useRef(filterKey);
  useEffect(() => {
    if (previousFilter.current === filterKey) return;
    previousFilter.current = filterKey;
    setPagination((prev) => ({ ...prev, pageIndex: 0 }));
    setRowSelection({});
  }, [filterKey]);
  const surfaceRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setUiViewState(`${stateKey}:pagination`, pagination);
  }, [stateKey, pagination]);
  useEffect(() => {
    setUiViewState(`${stateKey}:sorting`, sorting);
  }, [stateKey, sorting]);
  useEffect(() => {
    setUiViewState(`${stateKey}:visibility`, columnVisibility);
  }, [stateKey, columnVisibility]);
  useEffect(() => {
    setUiViewState(`${stateKey}:filter`, query);
  }, [stateKey, query]);

  // Returning from a detail restores the old position. A new result page starts at its first row.
  const lastView = useRef({ pagination, sorting, filterKey, query });
  useLayoutEffect(() => {
    const previous = lastView.current;
    if (
      previous.pagination !== pagination ||
      previous.sorting !== sorting ||
      previous.filterKey !== filterKey ||
      previous.query !== query
    ) {
      const list = surfaceRef.current?.querySelector<HTMLElement>('.workspace-data-grid');
      if (list) list.scrollTop = 0;
      lastView.current = { pagination, sorting, filterKey, query };
    }
  }, [pagination, sorting, filterKey, query]);

  useLayoutEffect(() => {
    if (loading) return;
    const root = surfaceRef.current;
    if (!root) return;
    const scroller = root.querySelector<HTMLElement>('.workspace-data-grid') ?? root;
    const saved = getUiViewState<{ top: number; left: number }>(`${stateKey}:scroll`, {
      top: 0,
      left: 0,
    });
    if (saved.top || saved.left) {
      scroller.scrollTop = saved.top;
      scroller.scrollLeft = saved.left;
    }
    const onScroll = () => {
      setUiViewState(`${stateKey}:scroll`, { top: scroller.scrollTop, left: scroller.scrollLeft });
    };
    scroller.addEventListener('scroll', onScroll, { passive: true });
    return () => scroller.removeEventListener('scroll', onScroll);
  }, [stateKey, loading]);
  const filtered = useMemo(
    () => (matchesFilter ? rows.filter((row) => matchesFilter(row, query) !== false) : rows),
    [rows, query, matchesFilter],
  );
  useEffect(() => {
    if (loading) return;
    const last = Math.max(0, Math.ceil(filtered.length / pagination.pageSize) - 1);
    if (pagination.pageIndex > last) setPagination((prev) => ({ ...prev, pageIndex: last }));
  }, [filtered.length, loading, pagination]);
  const table = useTable({
    features: dataGridFeatures,
    data: filtered,
    columns,
    getRowId: (row: TData) => row.id,
    state: { pagination, sorting, rowSelection, columnVisibility },
    enableRowSelection: true,
    onPaginationChange: setPagination,
    onSortingChange: setSorting,
    onRowSelectionChange: setRowSelection,
    onColumnVisibilityChange: setColumnVisibility,
  });
  function changeQuery(next: CrmFilterNode) {
    setQuery(next);
    setPagination((previous) => ({ ...previous, pageIndex: 0 }));
    setRowSelection({});
    setError('');
  }
  async function bulk(field: CrmBulkFieldId, value: string | null) {
    const ids = table.getSelectedRowModel().rows.map((row) => row.original.id);
    try {
      await Promise.resolve(onBulk(ids, field, value));
      setRowSelection({});
      setError('');
    } catch (failure: unknown) {
      setError((failure instanceof Error ? failure.message : '') || '无法保存，请重试');
    }
  }
  const selectedCount = table.getSelectedRowModel().rows.length;
  // Filter chips need a full wrapping row. Keep one set of controls and the same table context.
  const inlineHost = countFilterRules(query) === 0 ? toolbarHost : null;
  const inline = Boolean(inlineHost);
  const gridTools = useRef<HTMLDivElement>(null);
  // Moving the portal container keeps ReUI's active filter and keyboard focus store mounted.
  const [toolsRoot] = useState(() => document.createElement('div'));
  useLayoutEffect(() => {
    const target = inlineHost ?? gridTools.current;
    target?.appendChild(toolsRoot);
    return () => toolsRoot.remove();
  }, [inlineHost, toolsRoot]);
  const tools = (
    <div
      className={
        inline
          ? 'flex min-w-0 items-center gap-2 px-2 [&_input]:h-7'
          : 'crm-grid-tools flex min-w-0 flex-wrap items-center gap-2'
      }
    >
      {search}
      <Filters
        fields={fields}
        query={query}
        onQueryChange={changeQuery}
        labels={crmFilterLabels}
        operatorLabels={crmOperatorLabels}
        trigger={
          <Button variant="outline" size={inline ? 'icon-sm' : 'default'} aria-label="添加过滤">
            <FilterIcon aria-hidden="true" />
            {!inline && <span className="hidden @lg/workspace-pane:inline">筛选</span>}
          </Button>
        }
      />
      <div className={inline ? 'flex items-center gap-2' : 'ms-auto flex items-center gap-2'}>
        {countFilterRules(query) > 0 && (
          <Button
            variant="outline"
            aria-label="清除过滤"
            onClick={() => changeQuery(createFilterQuery() as unknown as CrmFilterNode)}
          >
            <FilterXIcon aria-hidden="true" />
            {!inline && <span className="hidden @lg/workspace-pane:inline">清除过滤</span>}
          </Button>
        )}
        <DataGridColumnVisibility
          table={table}
          trigger={
            <Button variant="outline" size={inline ? 'icon-sm' : 'default'} aria-label="显示字段">
              <Columns3Icon aria-hidden="true" />
              {!inline && <span className="hidden @lg/workspace-pane:inline">显示字段</span>}
            </Button>
          }
        />
      </div>
    </div>
  );
  return (
    <div
      ref={surfaceRef}
      aria-busy={loading}
      className="crm-directory-grid flex min-h-0 flex-1 flex-col"
    >
      <TooltipProvider>
        <DataGrid
          table={table}
          isLoading={loading}
          loadingMode="skeleton"
          recordCount={filtered.length}
          i18n={crmGridI18n}
          onRowClick={onView}
          tableLayout={{
            width: 'fixed',
            dense: true,
            headerBackground: true,
            headerSticky: true,
            headerBorder: false,
            rowBorder: false,
          }}
          tableClassNames={{ header: 'workspace-data-grid-head', bodyRow: 'hover:bg-transparent' }}
        >
          <div ref={gridTools} />
          {createPortal(tools, toolsRoot)}
          {selectedCount > 0 && (
            <CrmBulkActions
              selectedCount={selectedCount}
              fields={bulkFields}
              onApply={bulk}
              onClear={() => setRowSelection({})}
            />
          )}
          {error && (
            <p role="alert" className="p-3 text-sm text-destructive">
              {error}
            </p>
          )}
          <CrmGridSurface>
            <DataGridTable />
          </CrmGridSurface>
          <Separator />
          <footer className="flex shrink-0 items-center pt-(--space-workspace-list-gap)">
            <DataGridPagination
              sizes={[10, 20, 30]}
              moreLimit={3}
              info={compactPagination ? '共 {count} 条' : undefined}
            />
          </footer>
        </DataGrid>
      </TooltipProvider>
    </div>
  );
}
