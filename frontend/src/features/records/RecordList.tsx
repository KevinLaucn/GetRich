import { WorkspaceAction } from '@/components/common/WorkspaceAction';
import { WorkspaceSearch } from '@/components/common/WorkspaceField';
import { useState, type ChangeEvent } from 'react';
import { useMessageListGlide } from '@/hooks/useListGlide';
import { ListGlide } from '@/components/common/ListGlide';
import { Boxes, UsersRound, FileText, PackageCheck, ChevronRight } from 'lucide-react';
import { RecordStatusBadge } from '@/components/common/RecordStatusBadge';
import { SegmentedControl } from '@/components/common/SegmentedControl';

import { fmt, usd } from '@/lib/format';

export interface RecordListItem {
  id: string;
  name: string;
  status: string;
  spec?: string;
  customer?: string;
  contact?: string;
  channel?: string;
  warehouse?: string;
  due?: string;
  amount?: number;
  quantity?: number;
  min?: number;
}

export interface RecordListProps {
  rows: RecordListItem[];
  type: string;
  open: (row: RecordListItem) => void;
  focusId?: string;
  showTools?: boolean;
  flush?: boolean;
}

export function RecordList({
  rows,
  type,
  open,
  focusId,
  showTools = true,
  flush = false,
}: RecordListProps) {
  const [filter, setFilter] = useState('全部'),
    [query, setQuery] = useState('');
  const { hover, bindings, isHovered } = useMessageListGlide(
    JSON.stringify([filter, query, rows.map((row) => row.id)]),
  );
  const queue = type === 'queue';
  const filters = ['全部', ...new Set(rows.map((x) => x.status))].map((value) => ({
    value,
    label: value,
  }));
  const list = rows.filter(
    (x) =>
      (filter === '全部' || x.status === filter) &&
      [x.id, x.name, x.spec, x.customer, x.channel]
        .join(' ')
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
  );
  return (
    <>
      {showTools && (
        <div className="list-tools">
          <SegmentedControl label="按状态筛选" items={filters} active={filter} select={setFilter} />
          {!queue && (
            <WorkspaceSearch
              className="inline-search"
              value={query}
              onChange={(e: ChangeEvent<HTMLInputElement>) => setQuery(e.target.value)}
              placeholder="搜索记录"
              aria-label="搜索记录"
            />
          )}
        </div>
      )}
      <div
        className={'records glide-records glide-list' + (flush ? ' records-flush' : '')}
        {...bindings}
      >
        <ListGlide hover={hover} />
        {list.map((x) => (
          <WorkspaceAction
            key={x.id}
            data-record-id={x.id}
            data-glide-row={x.id}
            data-hovered={isHovered(x.id)}
            className={
              'record ' +
              (['contacts', 'quotes'].includes(type) ? 'record-contact ' : '') +
              (focusId === x.id ? 'highlight' : '')
            }
            onClick={() => open(x)}
          >
            <div className="row-icon">
              {type === 'inventory' ? (
                <Boxes className="size-4.5" />
              ) : type === 'contacts' ? (
                <UsersRound className="size-4.5" />
              ) : type === 'quotes' ? (
                <FileText className="size-4.5" />
              ) : (
                <PackageCheck className="size-4.5" />
              )}
            </div>
            <div className="record-title">
              <strong>{x.name}</strong>
              <small>{x.spec ?? x.customer ?? x.contact}</small>
              {type === 'contacts' && (
                <small>
                  {x.channel} · {x.id}
                </small>
              )}
              {type === 'quotes' && (
                <small>
                  {x.channel} · {x.id} · {x.due}
                </small>
              )}
            </div>
            {!['contacts', 'quotes'].includes(type) && (
              <>
                <div className="record-extra">
                  <span>{x.channel ?? x.warehouse}</span>
                  <small>{x.id}</small>
                </div>
                <div className="record-amount">
                  <strong>
                    {x.amount != null
                      ? usd(x.amount)
                      : x.quantity != null
                        ? fmt(x.quantity)
                        : (x.customer ?? '查看档案')}
                  </strong>
                  <small>{x.due ?? (x.min != null ? '安全库存 ' + x.min : '')}</small>
                </div>
              </>
            )}
            <RecordStatusBadge>{x.status}</RecordStatusBadge>
            <ChevronRight className="size-3.75 row-arrow" />
          </WorkspaceAction>
        ))}
        {!list.length && <p className="empty">没有匹配的记录，试试其他筛选条件。</p>}
      </div>
    </>
  );
}
