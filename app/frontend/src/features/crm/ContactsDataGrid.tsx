import { useMemo, type MouseEvent } from 'react';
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
  type?: 'contact' | 'company';
  onEdit: (row: CrmRecord) => void;
  onCreate?: (type: 'contact' | 'company') => void;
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
  type = 'contact',
  onEdit,
  onCreate,
  onSelect,
  accountEmail,
  profile,
  storageKey,
}: ContactsDataGridProps) {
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
                  className="h-auto max-w-full justify-start p-0"
                  onClick={(event: MouseEvent<HTMLButtonElement>) => {
                    event.stopPropagation();
                    onSelect(item);
                  }}
                >
                  <span className="truncate">{item.name}</span>
                  {item.starred && <Star className="size-3.5 fill-warning text-warning" aria-label="已标星" />}
                </Button>
                <ActionTooltip
                  label={secondaryText}
                  trigger={<p className="truncate text-xs text-muted-foreground">{secondaryText}</p>}
                />
              </div>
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
            </div>
          );
        },
      },
      {
        id: 'channels',
        accessorFn: (row) => groupRecordChannels(row).map((g) => g.meta.name).join(' '),
        header: ({ column }) => <DataGridColumnHeader title="沟通渠道" column={column} />,
        size: 160,
        enableSorting: false,
        enableHiding: true,
        meta: { headerTitle: '沟通渠道' },
        cell: ({ row }) => {
          const groups = groupRecordChannels(row.original);
          if (!groups.length) return <span className="text-muted-foreground">—</span>;
          const visible = groups.slice(0, 4);
          const overflow = groups.slice(4);
          return (
            <div
              className="flex items-center gap-1.5"
              onClick={(event: MouseEvent<HTMLDivElement>) => event.stopPropagation()}
            >
              {visible.map((group) => {
                const Icon = group.meta.icon;
                const tooltipText = `${group.meta.name}: ${group.items
                  .map((i) => i.externalValue)
                  .join(', ')}`;
                return (
                  <ActionTooltip
                    key={group.channel}
                    label={tooltipText}
                    trigger={
                      <span
                        className="inline-flex size-6 shrink-0 items-center justify-center rounded-md border border-border/60 bg-muted/40 text-muted-foreground"
                        aria-label={tooltipText}
                      >
                        <Icon className="size-3.5" aria-hidden="true" />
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
        sortingFn: (a: { getValue: (id: string) => unknown }, b: { getValue: (id: string) => unknown }, columnId: string) =>
          numericValue(a.getValue(columnId)) - numericValue(b.getValue(columnId)),
        cell: ({ getValue }) => {
          const val = getValue();
          return (
            <span className="tabular-nums">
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
        sortingFn: (a: { getValue: (id: string) => unknown }, b: { getValue: (id: string) => unknown }, columnId: string) =>
          numericValue(a.getValue(columnId)) - numericValue(b.getValue(columnId)),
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
            <Badge variant={isVip ? 'warning-light' : 'secondary'} className="font-normal">
              {value}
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
          if (!raw) return <span className="text-muted-foreground">—</span>;
          return <DateTimeText value={raw} mode="compact" fallback="—" />;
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
            return value ? <Badge variant="secondary">{String(value)}</Badge> : '—';
          }
          if (accessorKey === 'owner') {
            return (
              ownerOptions.find((owner) => owner.value === value)?.label ??
              (typeof value === 'string' && value ? value : '未分配')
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
            <span className="block truncate">
              {value != null && String(value) !== '' ? String(value) : '—'}
            </span>
          );
        },
      })),
    ],
    [type, title, onEdit, onSelect, ownerOptions],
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
      options: crm.sources.map((source) => ({ value: source.id, label: source.name })),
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

  const gridColumns = useMemo(
    () => columns.map((column) => ({
      ...column,
      meta: {
        ...column.meta,
        skeleton: 'accessorKey' in column && column.accessorKey === 'name' ? (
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
    })),
    [columns],
  );

  return (
    <CrmDirectoryGrid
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
      title={title}
      description={type === 'contact' ? `${rows.length} 位联系人` : `${rows.length} 家公司`}
      onCreate={onCreate}
      onView={onSelect}
      bulkFields={bulkFields}
      onBulk={handleBulk}
    />
  );
}
