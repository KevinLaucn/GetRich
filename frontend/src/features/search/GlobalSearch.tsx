import { useState, type ChangeEvent, type KeyboardEvent } from 'react';
import { WorkspaceAction } from '@/components/common/WorkspaceAction';
import { WorkspaceSearch } from '@/components/common/WorkspaceField';
import { Modal } from '@/components/common/Modal';
import { ArrowUpRight } from 'lucide-react';
import { useListGlide } from '@/hooks/useListGlide';
import { ListGlide } from '@/components/common/ListGlide';

export interface SearchRecord {
  id?: string;
  page: string;
  name?: string;
  title?: string;
  customer?: string;
  contact?: string;
  company?: string;
}

export interface GlobalSearchProps {
  records: SearchRecord[];
  go: (page: string, record?: SearchRecord) => void;
  close: () => void;
}

export function GlobalSearch({ records, go, close }: GlobalSearchProps) {
  const [qs, setQs] = useState('');
  const query = qs.trim().toLowerCase();
  const searchResults = records
    .filter((record) =>
      [record.name, record.id, record.customer, record.contact, record.company]
        .join(' ')
        .toLowerCase()
        .includes(query),
    )
    .slice(0, 11);
  const { hover, bindings, isHovered } = useListGlide(qs);
  return (
    <Modal title="全局搜索" close={close}>
      <WorkspaceSearch
        expanded
        value={qs}
        onChange={(e: ChangeEvent<HTMLInputElement>) => setQs(e.target.value)}
        placeholder="搜模块、询价或客户…"
        aria-label="搜索工作台"
        onKeyDown={(e: KeyboardEvent<HTMLInputElement>) => {
          if (e.key === 'Enter' && searchResults[0]) {
            const x = searchResults[0];
            go(x.page, x.id ? x : undefined);
          }
        }}
      />
      <div className="search-results glide-list" {...bindings}>
        <ListGlide hover={hover} />
        {searchResults.map((x) => (
          <WorkspaceAction
            key={x.id ?? x.page}
            data-glide-row={x.id ?? x.page}
            data-hovered={isHovered(x.id ?? x.page)}
            onClick={() => go(x.page, x.id ? x : undefined)}
          >
            <span>{x.name}</span>
            <small>{x.id ?? '模块'}</small>
            <ArrowUpRight className="size-3.5" />
          </WorkspaceAction>
        ))}
        {!searchResults.length && <p className="empty">没有匹配的记录</p>}
      </div>
    </Modal>
  );
}
