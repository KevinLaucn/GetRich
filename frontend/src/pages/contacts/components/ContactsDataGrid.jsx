import { useMemo, useState } from 'react';
import { ContactsGridView } from '@/components/blocks/solution-crm-3/components/contacts-grid';
import { ContactDetailSheet } from '@/components/blocks/solution-crm-3/components/contact-detail-sheet';
import { DataGridColumnHeader } from '@/components/reui/data-grid/data-grid-column-header';
import {
  DataGridTableRowSelect,
  DataGridTableRowSelectAll,
} from '@/components/reui/data-grid/data-grid-table';
import { Avatar, AvatarFallback } from '@/components/ui/avatar';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/reui/badge';
import { DropdownMenu, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { WorkspaceMenuContent, WorkspaceMenuItem } from '@/components/common/WorkspaceMenu';
import { useCRM } from '@/hooks/useCRM';
import { crmRows, readCRM, saveCRM, patchCRMRecords } from '@/services/crm';

export function ContactsDataGrid({
  rows,
  type = 'contact',
  onEdit,
  onCreate,
  accountEmail,
  profile,
  storageKey,
}) {
  const crm = useCRM(storageKey);
  const [detailId, setDetailId] = useState(null);
  const selected = crmRows(crm, type).find((row) => row.id === detailId);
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
  const columns = useMemo(
    () => [
      {
        id: 'select',
        header: () => <DataGridTableRowSelectAll />,
        cell: ({ row }) => <DataGridTableRowSelect row={row} />,
        size: 40,
        enableSorting: false,
        enableHiding: false,
      },
      {
        accessorKey: 'name',
        header: ({ column }) => <DataGridColumnHeader title={title} column={column} />,
        size: 220,
        enableSorting: true,
        enableHiding: false,
        meta: { headerTitle: title },
        cell: ({ row }) => (
          <div className="flex items-center gap-2">
            <Avatar className="size-8 shrink-0">
              <AvatarFallback>{Array.from(row.original.name).slice(0, 2).join('')}</AvatarFallback>
            </Avatar>
            <div className="min-w-0">
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <Button
                      variant="link"
                      size="sm"
                      className="workspace-data-grid-name h-auto justify-start p-0"
                    />
                  }
                  onClick={(event) => event.stopPropagation()}
                >
                  {row.original.name}
                </DropdownMenuTrigger>
                <WorkspaceMenuContent align="start">
                  <WorkspaceMenuItem
                    label="查看详情"
                    onClick={() => setDetailId(row.original.id)}
                  />
                  <WorkspaceMenuItem label="编辑客户" onClick={() => onEdit(row.original)} />
                </WorkspaceMenuContent>
              </DropdownMenu>
              <p className="truncate text-xs text-muted-foreground">
                {row.original.contact || '未填写联系方式'}
              </p>
            </div>
          </div>
        ),
      },
      ...[
        [
          type === 'company' ? 'contactCount' : 'company',
          type === 'company' ? '联系人数' : '公司',
          180,
        ],
        ['channel', '来源', 120],
        ['owner', '负责人', 150],
        ['orderCount', '订单', 90],
        ['sales', '销售额', 120],
        ['level', '客户等级', 110],
        ['lastContact', '上次沟通', 150],
        ['status', '客户状态', 130],
        ['note', '备注', 260],
      ].map(([accessorKey, label, size]) => ({
        accessorKey,
        size,
        enableSorting: true,
        enableHiding: true,
        meta: { headerTitle: label },
        header: ({ column }) => <DataGridColumnHeader title={label} column={column} />,
        cell: ({ getValue }) => {
          const value = getValue();
          if (accessorKey === 'status') return <Badge variant="secondary">{value}</Badge>;
          if (accessorKey === 'owner')
            return ownerOptions.find((owner) => owner.value === value)?.label ?? value ?? '未分配';
          return <span className="block truncate">{value ?? '—'}</span>;
        },
      })),
    ],
    [type, title, onEdit, ownerOptions],
  );
  const fields = useMemo(
    () => [
      { id: 'name', label: title, type: 'text', placeholder: `搜索${title}…` },
      { id: 'contact', label: '联系方式', type: 'text' },
      ...(type === 'contact'
        ? [
            {
              id: 'company',
              label: '公司',
              type: 'select',
              searchable: true,
              options: crm.companies.map((company) => ({
                value: company.name,
                label: company.name,
              })),
            },
          ]
        : [{ id: 'contactCount', label: '联系人数', type: 'number' }]),
      {
        id: 'sourceId',
        label: '来源',
        type: 'select',
        options: crm.sources.map((source) => ({ value: source.id, label: source.name })),
      },
      {
        id: 'levelId',
        label: '客户等级',
        type: 'select',
        options: crm.levels.map((level) => ({ value: level.id, label: level.name })),
      },
      {
        id: 'status',
        label: '客户状态',
        type: 'select',
        options: Array.from(new Set(rows.map((row) => row.status)), (value) => ({
          value,
          label: value,
        })),
      },
      { id: 'owner', label: '负责人', type: 'select', options: ownerOptions },
      { id: 'orderCount', label: '订单', type: 'number' },
      { id: 'sales', label: '销售额', type: 'number' },
      { id: 'note', label: '备注', type: 'text' },
      { id: 'lastContact', label: '上次沟通', type: 'text' },
    ],
    [crm, type, title, rows, ownerOptions],
  );
  const bulkFields = [
    {
      id: 'owner',
      label: '负责人',
      options: [{ value: 'none', label: '未分配' }, ...ownerOptions],
    },
    {
      id: 'sourceId',
      label: '来源',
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
  const editFromSheet = (row) => {
    setDetailId(null);
    onEdit(row);
  };
  return (
    <>
      <ContactsGridView
        rows={rows}
        columns={columns}
        fields={fields}
        title={title}
        description={`${rows.length} 条记录 · ${crm.companies.length} 家公司`}
        onCreate={onCreate}
        onView={(row) => setDetailId(row.id)}
        bulkFields={bulkFields}
        onBulk={(ids, field, value) =>
          saveCRM(
            patchCRMRecords(readCRM(storageKey), type, ids, field, value, ownerOptions),
            storageKey,
          )
        }
      />
      <ContactDetailSheet
        contact={selected}
        open={Boolean(selected)}
        onOpenChange={(open) => {
          if (!open) setDetailId(null);
        }}
        onEdit={editFromSheet}
        facts={
          selected
            ? [
                ['编号', selected.id],
                ['联系方式', selected.contact],
                ['公司', selected.company],
                ['来源', selected.channel],
                ['客户等级', selected.level],
                [
                  '负责人',
                  ownerOptions.find((owner) => owner.value === selected.owner)?.label ??
                    selected.owner ??
                    '未分配',
                ],
                ['联系人数', selected.contactCount],
                ['订单', selected.orderCount],
                ['销售额', selected.sales],
                ['上次沟通', selected.lastContact],
              ]
            : []
        }
      />
    </>
  );
}
