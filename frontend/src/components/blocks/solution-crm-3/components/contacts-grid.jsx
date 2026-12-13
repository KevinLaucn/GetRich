import { useMemo, useState } from 'react';
import { useTable } from '@tanstack/react-table';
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
import { WorkspaceDataGridSurface } from '@/components/common/WorkspaceDataGridSurface';
import { matchesCRMQuery } from '@/lib/crm-filters';
import { crmGridI18n, crmFilterLabels, crmOperatorLabels } from '@/config/crm-grid';
import { ContactsSelectionBar } from './contacts-selection-bar';

const defaultQuery = () =>
  createFilterQuery([
    createFilterRule({ id: 'name-1', path: ['name'], operator: 'contains', value: '' }),
  ]);

// Official solution-crm-3 composition; data and working business actions are slots.
export function ContactsGridView({
  rows,
  columns,
  fields,
  title,
  description,
  onCreate,
  onView,
  onBulk,
  bulkFields,
}) {
  const [pagination, setPagination] = useState({ pageIndex: 0, pageSize: 10 });
  const [sorting, setSorting] = useState([]);
  const [rowSelection, setRowSelection] = useState({});
  const [columnVisibility, setColumnVisibility] = useState({});
  const [query, setQuery] = useState(defaultQuery);
  const [error, setError] = useState('');
  const filtered = useMemo(
    () => rows.filter((row) => matchesCRMQuery(row, query) !== false),
    [rows, query],
  );
  const table = useTable({
    features: dataGridFeatures,
    data: filtered,
    columns,
    getRowId: (row) => row.id,
    state: { pagination, sorting, rowSelection, columnVisibility },
    enableRowSelection: true,
    onPaginationChange: setPagination,
    onSortingChange: setSorting,
    onRowSelectionChange: setRowSelection,
    onColumnVisibilityChange: setColumnVisibility,
  });
  function changeQuery(next) {
    setQuery(next);
    setPagination((previous) => ({ ...previous, pageIndex: 0 }));
    setRowSelection({});
    setError('');
  }
  function bulk(field, value) {
    const ids = table.getSelectedRowModel().rows.map((row) => row.original.id);
    try {
      onBulk(ids, field, value);
      setRowSelection({});
      setError('');
    } catch (failure) {
      setError(failure.message || '无法保存，请重试');
    }
  }
  const selectedCount = table.getSelectedRowModel().rows.length;
  return (
    <TooltipProvider>
      <DataGrid
        table={table}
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
              <FrameDescription>{description}</FrameDescription>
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
                    onClick={() => changeQuery(createFilterQuery())}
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
              <ContactsSelectionBar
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
            <WorkspaceDataGridSurface
              resetKey={JSON.stringify([
                filtered.map((row) => row.id),
                sorting,
                pagination,
                columnVisibility,
              ])}
            >
              <DataGridTable />
            </WorkspaceDataGridSurface>
            <Separator />
            <FrameFooter>
              <DataGridPagination sizes={[10, 20, 30]} />
            </FrameFooter>
          </FramePanel>
        </Frame>
      </DataGrid>
    </TooltipProvider>
  );
}
export { ContactsGridView as DataGridView };
