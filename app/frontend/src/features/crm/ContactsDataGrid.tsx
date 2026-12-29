import { useWorkspaceWidth } from '@/hooks/useWorkspaceWidth';
import { useMemo, type MouseEvent, type ReactNode } from 'react';
import { MoreHorizontal, Star } from 'lucide-react';
import type { ColumnDef, TableFeatures } from '@tanstack/react-table';
import { CrmDirectoryGrid, type CrmFilterField } from './CrmDirectoryGrid';
import type { CrmBulkField, CrmBulkFieldId } from './CrmBulkActions';
import { DataGridColumnHeader } from '@/components/reui/data-grid/data-grid-column-header';
import {
  DataGridTableRowSelect,
  DataGridTableRowSelectAll,
} from '@/components/reui/data-grid/data-grid-table';
import { ContactAvatar } from '@/components/common/ContactAvatar';
import { ActionTooltip } from '@/components/common/ActionTooltip';
import { DateTimeText } from '@/components/common/datetime/DateTimeText';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { Badge } from '@/components/reui/badge';
import { DropdownMenu, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { WorkspaceMenuContent, WorkspaceMenuItem } from '@/components/common/WorkspaceMenu';
import { useCRM } from './useCRM';
import { matchesCRMQuery } from './crm-filters';
import { groupRecordChannels } from './crm-channels';
import { readCRM, saveCRM, patchCRMRecords, type CrmRecord } from './crm-browser-store';
import { bulkPatchCrmRecordsApi, type CrmDataProfile } from '@/services/crm';

export interface ContactsDataGridProps {
  rows: CrmRecord[];
  search: ReactNode;
  toolbarHost: HTMLDivElement | null;
  filterKey: string;
  type?: 'contact' | 'company';
  onEdit: (row: CrmRecord) => void;
  onSelect: (row: CrmRecord) => void;
  accountEmail?: string;
  profile?: CrmDataProfile | null;
  storageKey: string | null;
}

function formatSalesValue(row: CrmRecord): string {
  const numeric =
    typeof row.sales === 'number'
      ? row.sales
      : row.salesAmount != null
        ? Number(row.salesAmount)
        : typeof row.sales === 'string'
          ? Number(row.sales.replace(/[^0-9.-]/g, ''))
          : NaN;
  if (!Number.isFinite(numeric)) {
    return typeof row.sales === 'string' && row.sales.trim() ? row.sales : '—';
  }
  const currency = row.salesCurrency || 'USD';
  try {
    return new Intl.NumberFormat('zh-CN', {
      style: 'currency',
      currency,
      maximumFractionDigits: 2,
    }).format(numeric);
  } catch {
    return `${currency} ${numeric.toFixed(2)}`;
  }
}

function numericValue(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Number(value.replace(/[^0-9.-]/g, ''));
    if (Number.isFinite(parsed)) return parsed;
  }
  return Number.NEGATIVE_INFINITY;
}

export function ContactsDataGrid({
  rows,
  search,
  toolbarHost,
  filterKey,
  type = 'contact',
  onEdit,
  onSelect,
  accountEmail,
  profile,
  storageKey,
}: ContactsDataGridProps) {
  const { ref: host, width: space } = useWorkspaceWidth();
  // Only collapse defaults. Optional columns explicitly enabled by the user can still scroll.
  const compact = space < 900;
  const merged = space < 780;
  const hideChannels = space < 470;
  const slim = space < 564;
  const minimal = space < 418;
  const crm = useCRM(storageKey, profile, accountEmail);
  const ownerOptions = useMemo(
    () => [
      {
        value: accountEmail || 'local-operator',
        label: profile?.fullName || accountEmail || '当前账号',
      },
    ],
    [accountEmail, profile?.fullName],
  );
  const title = type === 'company' ? '公司' : '联系人';

  const columns = useMemo<ColumnDef<TableFeatures, CrmRecord, unknown>[]>(
    () => [
      {
        id: 'select',
        header: () => <DataGridTableRowSelectAll />,
        cell: ({ row }) => (
          <div onClick={(event: MouseEvent<HTMLDivElement>) => event.stopPropagation()}>
            <DataGridTableRowSelect row={row} />
          </div>
        ),
        size: 40,
        enableSorting: false,
        enableHiding: false,
      },
      {
        accessorKey: 'name',
        header: ({ column }) => <DataGridColumnHeader title={title} column={column} />,
        size: 256,
        enableSorting: true,
        enableHiding: false,
        meta: { headerTitle: title },
        cell: ({ row }) => {
          const item = row.original;
          const secondaryText =
            (merged && item.company !== item.name && item.company) ||
            item.identities?.find((identity) => identity.isPrimary)?.externalValue ||
            item.contact ||
            item.identities?.[0]?.externalValue ||
            '未填写联系方式';
          return (
            <div className="flex min-w-0 items-center gap-2">
              <ContactAvatar
                identity={item.id}
                displayName={item.name}
                email={item.contact}
                size="default"
                className="shrink-0"
              />
              <div className="min-w-0 flex-1">
                <Button
                  type="button"
                  variant="link"
                  size="sm"
                  className="h-auto max-w-full justify-start p-0 text-foreground"
                  onClick={(event: MouseEvent<HTMLButtonElement>) => {
                    event.stopPropagation();
                    onSelect(item);
                  }}
                >
                  <span className="truncate">{item.name}</span>
                  {item.starred && (
                    <Star className="size-3.5 fill-warning text-warning" aria-label="已标星" />
                  )}
                </Button>
                <ActionTooltip
                  label={secondaryText}
                  trigger={
                    <p className="truncate text-xs text-muted-foreground">{secondaryText}</p>
                  }
                />
              </div>
            </div>
          );
        },
      },
      {
        id: 'channels',
        accessorFn: (row) =>
          groupRecordChannels(row)
            .map((g) => g.meta.name)
            .join(' '),
        header: ({ column }) => <DataGridColumnHeader title="沟通渠道" column={column} />,
        size: 160,
        enableSorting: false,
        enableHiding: true,
        meta: { headerTitle: '沟通渠道' },
        cell: ({ row }) => {
          const groups = groupRecordChannels(row.original);
          if (!groups.length) return <span className="text-muted-foreground">—</span>;
          const limit = compact ? 2 : 3;
          const visible = groups.slice(0, limit);
          const overflow = groups.slice(limit);
          return (
            <div
              className="flex items-center gap-1.5"
              onClick={(event: MouseEvent<HTMLDivElement>) => event.stopPropagation()}
            >
              {visible.map((group) => {
                const tooltipText = `${group.meta.name}: ${group.items
                  .map((i) => i.externalValue)
                  .join(', ')}`;
                return (
                  <ActionTooltip
                    key={group.channel}
                    label={tooltipText}
                    trigger={
                      <span className="inline-flex shrink-0 items-center" aria-label={tooltipText}>
                        <group.meta.icon className="size-4 text-muted-foreground" />
                      </span>
                    }
                  />
                );
              })}
              {overflow.length > 0 && (
                <ActionTooltip
                  label={overflow
                    .map((g) => `${g.meta.name}: ${g.items.map((i) => i.externalValue).join(', ')}`)
                    .join(' · ')}
                  trigger={
                    <Badge variant="secondary" size="sm">
                      +{overflow.length}
                    </Badge>
                  }
                />
              )}
            </div>
          );
        },
      },
      {
        accessorKey: 'orderCount',
        header: ({ column }) => <DataGridColumnHeader title="订单数" column={column} />,
        size: 95,
        enableSorting: true,
        enableHiding: true,
        meta: { headerTitle: '订单数' },
        sortingFn: (
          a: { getValue: (id: string) => unknown },
          b: { getValue: (id: string) => unknown },
          columnId: string,
        ) => numericValue(a.getValue(columnId)) - numericValue(b.getValue(columnId)),
        cell: ({ getValue }) => {
          const val = getValue();
          return (
            <span className="block truncate tabular-nums">
              {typeof val === 'number' && Number.isFinite(val) ? String(val) : '—'}
            </span>
          );
        },
      },
      {
        accessorKey: 'sales',
        header: ({ column }) => <DataGridColumnHeader title="销售额" column={column} />,
        size: 120,
        enableSorting: true,
        enableHiding: true,
        meta: { headerTitle: '销售额' },
        sortingFn: (
          a: { getValue: (id: string) => unknown },
          b: { getValue: (id: string) => unknown },
          columnId: string,
        ) => numericValue(a.getValue(columnId)) - numericValue(b.getValue(columnId)),
        cell: ({ row }) => (
          <span className="block truncate tabular-nums">{formatSalesValue(row.original)}</span>
        ),
      },
      {
        accessorKey: 'level',
        header: ({ column }) => <DataGridColumnHeader title="客户等级" column={column} />,
        size: 110,
        enableSorting: true,
        enableHiding: true,
        meta: { headerTitle: '客户等级' },
        cell: ({ getValue }) => {
          const value = getValue();
          if (typeof value !== 'string' || !value.trim()) {
            return <span className="text-muted-foreground">—</span>;
          }
          const isVip = /vip|重点|核心/i.test(value);
          return (
            <Badge
              variant={isVip ? 'warning-light' : 'secondary'}
              className="max-w-full font-normal"
              title={value}
            >
              <span className="truncate">{value}</span>
            </Badge>
          );
        },
      },
      {
        accessorKey: 'lastContact',
        header: ({ column }) => <DataGridColumnHeader title="上次沟通" column={column} />,
        size: 130,
        enableSorting: true,
        enableHiding: true,
        meta: { headerTitle: '上次沟通' },
        cell: ({ row }) => {
          const raw = row.original.lastContactAt || row.original.lastContact;
          const owner = row.original.owner;
          return (
            <div className="grid min-w-0 gap-0.5">
              {raw ? <DateTimeText value={raw} mode="compact" fallback="—" /> : '—'}
              {merged && owner && (
                <span className="truncate text-xs text-muted-foreground">
                  {ownerOptions.find((o) => o.value === owner)?.label ?? owner}
                </span>
              )}
            </div>
          );
        },
      },
      ...(
        [
          [
            type === 'company' ? 'contactCount' : 'company',
            type === 'company' ? '联系人数' : '公司',
            160,
          ],
          ['contact', '联系方式', 180],
          ['channel', '客户来源', 110],
          ['owner', '负责人', 130],
          ['status', '客户状态', 120],
          ['note', '备注', 220],
          ['createdAt', '创建时间', 140],
        ] as Array<[string, string, number]>
      ).map(([accessorKey, label, size]): ColumnDef<TableFeatures, CrmRecord, unknown> => ({
        accessorKey,
        size,
        enableSorting: true,
        enableHiding: true,
        meta: { headerTitle: label },
        header: ({ column }) => <DataGridColumnHeader title={label} column={column} />,
        cell: ({ getValue }) => {
          const value = getValue();
          if (accessorKey === 'status') {
            return value ? (
              <Badge variant="secondary" className="max-w-full" title={String(value)}>
                <span className="truncate">{String(value)}</span>
              </Badge>
            ) : (
              '—'
            );
          }
          if (accessorKey === 'owner') {
            const label =
              ownerOptions.find((owner) => owner.value === value)?.label ??
              (typeof value === 'string' && value ? value : '');
            return label ? (
              <span className="flex min-w-0 items-center gap-1.5">
                <ContactAvatar size="sm" identity={String(value)} displayName={label} />
                <span className="truncate" title={label}>
                  {label}
                </span>
              </span>
            ) : (
              <span className="text-muted-foreground">未分配</span>
            );
          }
          if (accessorKey === 'createdAt') {
            return typeof value === 'string' && value ? (
              <DateTimeText value={value} mode="compact" fallback="—" />
            ) : (
              '—'
            );
          }
          return (
            <span className="block truncate" title={typeof value === 'string' ? value : undefined}>
              {value != null && String(value) !== '' ? String(value) : '—'}
            </span>
          );
        },
      })),
      {
        id: 'actions',
        header: () => null,
        size: 40,
        enableHiding: false,
        enableSorting: false,
        cell: ({ row }) => {
          const item = row.original;
          return (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    className="workspace-data-grid-name"
                    aria-label={`${item.name} 的更多操作`}
                  />
                }
                onClick={(event: MouseEvent<HTMLButtonElement>) => event.stopPropagation()}
              >
                <MoreHorizontal />
              </DropdownMenuTrigger>
              <WorkspaceMenuContent align="end">
                <WorkspaceMenuItem label="查看详情" onClick={() => onSelect(item)} />
                <WorkspaceMenuItem label="编辑资料" onClick={() => onEdit(item)} />
              </WorkspaceMenuContent>
            </DropdownMenu>
          );
        },
      },
    ],
    [type, title, onEdit, onSelect, ownerOptions, merged, compact],
  );

  const fields = useMemo<CrmFilterField[]>(
    () => [
      { id: 'name', label: title, type: 'text' as const, placeholder: `搜索${title}…` },
      { id: 'contact', label: '联系方式', type: 'text' as const },
      ...(type === 'contact'
        ? [
            {
              id: 'company',
              label: '公司',
              type: 'select' as const,
              searchable: true,
              options: crm.companies.map((company) => ({
                value: company.name,
                label: company.name,
              })),
            },
          ]
        : [{ id: 'contactCount', label: '联系人数', type: 'number' as const }]),
      {
        id: 'sourceId',
        label: '客户来源',
        type: 'select' as const,
        options: crm.sources.map((source) => ({ value: source.id, label: source.name })),
      },
      {
        id: 'levelId',
        label: '客户等级',
        type: 'select' as const,
        options: crm.levels.map((level) => ({ value: level.id, label: level.name })),
      },
      {
        id: 'status',
        label: '客户状态',
        type: 'select' as const,
        options: Array.from(new Set(rows.map((row) => row.status)), (value) => ({
          value,
          label: value,
        })),
      },
      { id: 'owner', label: '负责人', type: 'select' as const, options: ownerOptions },
      { id: 'orderCount', label: '订单数', type: 'number' as const },
      { id: 'sales', label: '销售额', type: 'number' as const },
      { id: 'note', label: '备注', type: 'text' as const },
    ],
    [crm, type, title, rows, ownerOptions],
  );

  const bulkFields: CrmBulkField[] = [
    {
      id: 'owner',
      label: '负责人',
      options: [{ value: 'none', label: '未分配' }, ...ownerOptions],
    },
    {
      id: 'sourceId',
      label: '客户来源',
      options: crm.sources
        .filter((source) => !source.inactive)
        .map((source) => ({ value: source.id, label: source.name })),
    },
    {
      id: 'levelId',
      label: '客户等级',
      options: [
        { value: 'none', label: '未设置' },
        ...crm.levels.map((level) => ({ value: level.id, label: level.name })),
      ],
    },
  ];

  async function handleBulk(ids: string[], field: CrmBulkFieldId, value: string | null) {
    if (crm.isServerBacked) {
      const normalizedValue = value === 'none' ? null : value;
      await bulkPatchCrmRecordsApi({
        kind: type,
        ids,
        owner: field === 'owner' ? normalizedValue : undefined,
        sourceId: field === 'sourceId' ? (normalizedValue ?? undefined) : undefined,
        levelId: field === 'levelId' ? normalizedValue : undefined,
      });
      return;
    }
    saveCRM(
      patchCRMRecords(readCRM(storageKey), type, ids, field, value, ownerOptions),
      storageKey,
    );
  }

  const gridColumns = useMemo(() => {
    const relation = type === 'company' ? 'contactCount' : 'company';
    const sizes: Record<string, number> = {
      select: 36,
      name: minimal ? 164 : compact ? 180 : 232,
      [relation]: compact ? 110 : 138,
      channels: compact ? 100 : 128,
      level: 104,
      lastContact: 104,
      owner: compact ? 102 : 118,
      actions: 40,
    };
    const removed = new Set([
      ...(merged ? [relation, 'owner'] : []),
      ...(slim ? ['level'] : []),
      ...(minimal ? ['lastContact'] : []),
      ...(hideChannels ? ['channels'] : []),
    ]);
    const key = (column: (typeof columns)[number]) =>
      'accessorKey' in column ? String(column.accessorKey) : (column.id ?? '');
    const order = Object.keys(sizes).slice(0, -1);
    const position = (id: string) =>
      id === 'actions' ? order.length + 1 : order.includes(id) ? order.indexOf(id) : order.length;
    return columns
      .filter((column) => !removed.has(key(column)))
      .sort((a, b) => position(key(a)) - position(key(b)))
      .map((column) => ({
        ...column,
        size: sizes[key(column)] ?? column.size,
        meta: {
          ...column.meta,
          skeleton:
            'accessorKey' in column && column.accessorKey === 'name' ? (
              <div className="flex items-center gap-2">
                <Skeleton className="size-8 shrink-0 rounded-full" />
                <div className="grid flex-1 gap-1">
                  <Skeleton className="h-4 w-2/3" />
                  <Skeleton className="h-3 w-5/6" />
                </div>
              </div>
            ) : (
              <Skeleton className="h-4 w-2/3" />
            ),
        },
      }));
  }, [columns, merged, minimal, slim, hideChannels, compact, type]);

  return (
    <div className="flex min-w-0 min-h-0 flex-1 flex-col" ref={host}>
      <CrmDirectoryGrid
        search={search}
        toolbarHost={toolbarHost}
        compactPagination={slim}
        filterKey={filterKey}
        stateKey={`contacts:${type}`}
        defaultColumnVisibility={{
          contact: false,
          channel: false,
          orderCount: false,
          sales: false,
          status: false,
          note: false,
          createdAt: false,
        }}
        loading={crm.isLoading}
        matchesFilter={matchesCRMQuery}
        rows={rows}
        columns={gridColumns}
        fields={fields}
        onView={onSelect}
        bulkFields={bulkFields}
        onBulk={handleBulk}
      />
    </div>
  );
}
