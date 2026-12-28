import { useEffect, useMemo, useRef, useState } from 'react';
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
import {
  createFilterQuery,
  createFilterRule,
  countFilterRules,
} from '@/components/reui/filters/filters-query';
import {
  Frame,
  FrameHeader,
  FrameTitle,
  FrameDescription,
  FramePanel,
  FrameFooter,
} from '@/components/reui/frame';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { Separator } from '@/components/ui/separator';
import { TooltipProvider } from '@/components/ui/tooltip';
import {
  FilterIcon,
  UserPlusIcon,
  Columns3Icon,
  FilterXIcon,
  Building2Icon,
  ChevronDownIcon,
} from 'lucide-react';
import { DropdownMenu, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { WorkspaceMenuContent, WorkspaceMenuItem } from '@/components/common/WorkspaceMenu';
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

const defaultQuery = (): CrmFilterNode =>
  createFilterQuery([
    createFilterRule({ id: 'name-1', path: ['name'], operator: 'contains', value: '' }),
  ]) as unknown as CrmFilterNode;

export interface CrmDirectoryGridProps<TData extends { id: string }> {
  rows: TData[];
  columns: readonly ColumnDef<TableFeatures, TData, unknown>[];
  fields: CrmFilterField[];
  title: string;
  description: string;
  loading?: boolean;
  stateKey?: string;
  defaultColumnVisibility?: Record<string, boolean>;
  onCreate?: (type: 'contact' | 'company') => void;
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
  title,
  description,
  loading = false,
  stateKey = 'crm:default',
  defaultColumnVisibility = {},
  onCreate,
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

  useEffect(() => {
    const root = surfaceRef.current;
    if (!root) return;
    const scroller = root.querySelector<HTMLElement>('.workspace-data-grid, [data-slot="scroll-area-viewport"], table')?.parentElement ?? root;
    const saved = getUiViewState<{ top: number; left: number }>(`${stateKey}:scroll`, { top: 0, left: 0 });
    if (saved.top || saved.left) {
      scroller.scrollTop = saved.top;
      scroller.scrollLeft = saved.left;
    }
    const onScroll = () => {
      setUiViewState(`${stateKey}:scroll`, { top: scroller.scrollTop, left: scroller.scrollLeft });
    };
    scroller.addEventListener('scroll', onScroll, { passive: true });
    return () => scroller.removeEventListener('scroll', onScroll);
  }, [stateKey]);
  const filtered = useMemo(
    () => (matchesFilter ? rows.filter((row) => matchesFilter(row, query) !== false) : rows),
    [rows, query, matchesFilter],
  );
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
  return (
    <div ref={surfaceRef} aria-busy={loading}>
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
          headerBorder: false,
          rowBorder: false,
        }}
        tableClassNames={{ header: 'workspace-data-grid-head', bodyRow: 'hover:bg-transparent' }}
      >
        <Frame spacing="sm" className="w-full">
          <FrameHeader className="flex-row flex-wrap items-center justify-between gap-3">
            <div className="flex flex-col gap-1">
              <FrameTitle>{title}</FrameTitle>
              {loading ? (
                <Skeleton className="h-4 w-20" />
              ) : (
                <FrameDescription>{description}</FrameDescription>
              )}
            </div>
            <DropdownMenu>
              <DropdownMenuTrigger render={<Button type="button" disabled={!onCreate} />}>
                <UserPlusIcon aria-hidden="true" />
                新建
                <ChevronDownIcon aria-hidden="true" />
              </DropdownMenuTrigger>
              <WorkspaceMenuContent align="end">
                <WorkspaceMenuItem
                  label="新建联系人"
                  icon={UserPlusIcon}
                  onClick={() => onCreate?.('contact')}
                />
                <WorkspaceMenuItem
                  label="新建公司"
                  icon={Building2Icon}
                  onClick={() => onCreate?.('company')}
                />
              </WorkspaceMenuContent>
            </DropdownMenu>
          </FrameHeader>
          <FramePanel className="p-0 shadow-none">
            <div className="flex flex-wrap items-center justify-between gap-2 px-(--frame-panel-header-px) py-(--frame-panel-header-py)">
              <Filters
                fields={fields}
                query={query}
                onQueryChange={changeQuery}
                labels={crmFilterLabels}
                operatorLabels={crmOperatorLabels}
                trigger={
                  <Button variant="outline" aria-label="添加过滤">
                    <FilterIcon aria-hidden="true" />
                    过滤
                  </Button>
                }
              />
              <div className="flex items-center gap-2">
                {countFilterRules(query) > 0 && (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => changeQuery(createFilterQuery() as unknown as CrmFilterNode)}
                  >
                    <FilterXIcon aria-hidden="true" />
                    清除过滤
                  </Button>
                )}
                <DataGridColumnVisibility
                  table={table}
                  trigger={
                    <Button variant="outline" size="sm">
                      <Columns3Icon aria-hidden="true" />
                      显示字段
                    </Button>
                  }
                />
              </div>
            </div>
            {selectedCount ? (
              <CrmBulkActions
                selectedCount={selectedCount}
                fields={bulkFields}
                onApply={bulk}
                onClear={() => setRowSelection({})}
              />
            ) : (
              <Separator />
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
            <FrameFooter>
              <DataGridPagination sizes={[10, 20, 30]} />
            </FrameFooter>
          </FramePanel>
        </Frame>
      </DataGrid>
    </TooltipProvider>
    </div>
  );
}
