import { Spinner } from '@/components/ui/spinner';
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore, type ChangeEvent, type KeyboardEvent } from 'react';
import { WorkspaceAction } from '@/components/common/WorkspaceAction';
import { WorkspaceSearch } from '@/components/common/WorkspaceField';
import { Modal } from '@/components/common/Modal';
import { ArrowUpRight } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { crmRows, readCRM, subscribeCRM } from '@/services/crm-browser-store';
import { Button } from '@/components/ui/button';
import { searchCrmRecords } from '@/services/crm';
import { cachePolicies, queryKeys } from '@/lib/query-client';

export interface SearchRecord {
  id?: string;
  page: string;
  name?: string;
  title?: string;
  customer?: string;
  contact?: string;
  company?: string;
  type?: string;
}

export interface GlobalSearchProps {
  records: SearchRecord[];
  crmScope: string | null;
  localCrmKey: string | null;
  go: (page: string, record?: SearchRecord) => void;
  close: () => void;
}

export function GlobalSearch({ records, crmScope, localCrmKey, go, close }: GlobalSearchProps) {
  const [qs, setQs] = useState('');
  const [composing, setComposing] = useState(false);
  const [debounced, setDebounced] = useState('');
  const query = qs.trim();
  const comparable = query.toLowerCase();
  useEffect(() => {
    if (!crmScope || composing || !query) return;
    const timer = window.setTimeout(() => setDebounced(query), 180);
    return () => window.clearTimeout(timer);
  }, [crmScope, composing, query]);
  const shouldSearchCrm = Boolean(crmScope && query && !composing);
  const requestQuery = shouldSearchCrm && query === debounced ? debounced : '';
  const remote = useQuery({
    queryKey: queryKeys.crm.search(crmScope ?? '', requestQuery),
    queryFn: ({ signal }) => searchCrmRecords(requestQuery, signal),
    enabled: Boolean(requestQuery),
    ...cachePolicies.globalSearch,
    retry: false,
  });
  const readLocal = useCallback(() => readCRM(localCrmKey), [localCrmKey]);
  const local = useSyncExternalStore(subscribeCRM, readLocal, readLocal);
  const localRecords = useMemo((): SearchRecord[] => {
    if (crmScope) return [];
    return [...crmRows(local, 'contact'), ...crmRows(local, 'company')]
      .map(({ id, name, type, contact, company }) => ({ id, name, type, contact, company, page: 'contacts' }));
  }, [crmScope, local]);
  const localMatches = [...records, ...localRecords].filter((record) =>
    [record.name, record.id, record.customer, record.contact, record.company]
      .join(' ')
      .toLowerCase()
      .includes(comparable),
  );
  const crmLoading = shouldSearchCrm && (!requestQuery || remote.isPending);
  const crmError = Boolean(requestQuery && remote.isError);
  const remoteMatches = requestQuery
    ? (remote.data?.items ?? []).map((item) => ({ ...item, page: 'contacts' }))
    : [];
  const searchResults = [...localMatches, ...remoteMatches].slice(0, 11);
  return (
    <Modal title="全局搜索" close={close}>
      <WorkspaceSearch
        expanded
        value={qs}
        onChange={(e: ChangeEvent<HTMLInputElement>) => setQs(e.target.value)}
        maxLength={128}
        onCompositionStart={() => setComposing(true)}
        onCompositionEnd={(event) => { setQs(event.currentTarget.value); setComposing(false); }}
        placeholder="搜模块或客户…"
        aria-label="搜索工作台"
        onKeyDown={(e: KeyboardEvent<HTMLInputElement>) => {
          if (e.key === 'Enter' && !composing && !e.nativeEvent.isComposing && searchResults[0]) {
            const x = searchResults[0];
            go(x.page, x.id ? x : undefined);
          }
        }}
      />
      <div className="search-results workspace-row-list">

        {searchResults.map((x) => (
          <WorkspaceAction
            key={x.id ? `${x.page}:${x.type ?? ''}:${x.id}` : x.page}
            data-workspace-row={x.id ?? x.page}
            onClick={() => go(x.page, x.id ? x : undefined)}
          >
            <span>{x.name}</span>
            <small>{x.id ?? '模块'}</small>
            <ArrowUpRight className="size-3.5" />
          </WorkspaceAction>
        ))}
        {crmLoading && <p className="empty flex items-center justify-center gap-2" role="status"><Spinner aria-hidden="true" />正在搜索客户…</p>}
        {crmError && (
          <p className="empty" role="status">
            未能搜索客户。 <Button variant="link" size="xs" onClick={() => void remote.refetch()}>重试</Button>
          </p>
        )}
        {!crmLoading && !crmError && !searchResults.length && <p className="empty">没有匹配的记录</p>}
      </div>
    </Modal>
  );
}
