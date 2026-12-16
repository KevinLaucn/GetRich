import { useEffect, useState } from 'react';
import {
  Files,
  FileClock,
  MessagesSquare,
  FileInput,
  FileCheck2,
  Layers,
  Globe2,
  type LucideIcon,
} from 'lucide-react';
import type { LocalProfile, WorkspaceRecord } from '@/app/App';
import { WorkspaceDirectory } from '@/components/common/WorkspaceDirectory';
import { RecordList } from '@/features/records/RecordList';
import { Empty, EmptyHeader, EmptyTitle, EmptyDescription } from '@/components/ui/empty';
import { Button } from '@/components/ui/button';
import { quotes as sampleQuotes } from '@/services/demo-records';
import { usesExampleData, usesLiveData } from '@/config/data-source';
import { getUiViewState, setUiViewState } from '@/lib/query-client';

interface QuoteCategory {
  id: string;
  name: string;
  icon: LucideIcon;
  statuses?: readonly string[];
}

interface QuoteRecord extends WorkspaceRecord {
  customer?: string;
  channel: string;
  status: string;
  note?: string;
  due?: string;
}

export interface QuotesPageProps {
  open: (record: WorkspaceRecord) => void;
  focusId: string | null;
  profile: LocalProfile;
}

const categories: readonly QuoteCategory[] = [
  { id: 'all', name: '全部询价', icon: Files },
  { id: 'pending', name: '待报价', icon: FileClock, statuses: ['待报价'] },
  { id: 'following', name: '跟进中', icon: MessagesSquare, statuses: ['等设计稿', '已报价'] },
  { id: 'design', name: '等设计稿', icon: FileInput, statuses: ['等设计稿'] },
  { id: 'quoted', name: '已报价', icon: FileCheck2, statuses: ['已报价'] },
];
export function QuotesPage({ open, focusId, profile }: QuotesPageProps) {
  const example = usesExampleData(profile);
  const quotes: readonly QuoteRecord[] = example ? (sampleQuotes as QuoteRecord[]) : [];
  const [category, setCategory] = useState<string>(() =>
    getUiViewState<string>('quotes:category', 'all'),
  );
  const [channel, setChannel] = useState<string>(() =>
    getUiViewState<string>('quotes:channel', 'all'),
  );
  const [query, setQuery] = useState<string>(() =>
    getUiViewState<string>('quotes:query', ''),
  );
  useEffect(() => {
    setUiViewState('quotes:category', category);
  }, [category]);
  useEffect(() => {
    setUiViewState('quotes:channel', channel);
  }, [channel]);
  useEffect(() => {
    setUiViewState('quotes:query', query);
  }, [query]);
  useEffect(() => {
    if (focusId) {
      setCategory('all');
      setChannel('all');
      setQuery('');
    }
  }, [focusId]);
  const selected = categories.find((item) => item.id === category) ?? categories[0];
  const inCategory = quotes.filter(
    (item) => !selected.statuses || selected.statuses.includes(item.status),
  );
  const rows = inCategory.filter(
    (item) =>
      (channel === 'all' || channel === item.channel) &&
      [item.id, item.name, item.customer, item.channel, item.status, item.note, item.due]
        .join(' ')
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
  );
  const channels = [
    { id: 'all', name: '全部渠道', icon: Layers },
    ...Array.from(new Set(quotes.map((item) => item.channel)), (name) => ({
      id: name,
      name,
      icon: Globe2,
    })),
  ];
  const clear = (): void => {
    setCategory('all');
    setChannel('all');
    setQuery('');
  };
  return (
    <WorkspaceDirectory
      sidebarLabel="询价与报价侧栏"
      mainLabel="询价列表"
      searchLabel="搜索询价"
      searchPlaceholder="搜索客户、需求、编号或备注…"
      query={query}
      onQueryChange={setQuery}
      categoryLabel="询价分类"
      categories={categories.map((item) => ({
        ...item,
        count: quotes.filter((row) => !item.statuses || item.statuses.includes(row.status)).length,
      }))}
      category={category}
      onCategoryChange={setCategory}
      channels={channels.map((item) => ({
        ...item,
        count: inCategory.filter((row) => item.id === 'all' || row.channel === item.id).length,
      }))}
      channel={channel}
      onChannelChange={setChannel}
      title={selected.name}
      resultText={`${rows.length} 条询价${channel === 'all' ? '' : ` · ${channel}`}`}
      filtered={category !== 'all' || channel !== 'all' || Boolean(query)}
      onClear={clear}
      demoNote={example ? '本地演示询价 · 未发送真实报价' : undefined}
    >
      {rows.length ? (
        <RecordList
          key={category + channel + query}
          rows={rows as unknown as import('@/features/records/RecordList').RecordListItem[]}
          open={(row) => open(row as unknown as WorkspaceRecord)}
          type="quotes"
          focusId={focusId ?? undefined}
          showTools={false}
          flush
        />
      ) : (
        <Empty>
          <EmptyHeader>
            <EmptyTitle>
              {usesLiveData(profile) ? '真实询价尚未接入' : example ? '没有匹配的询价' : '暂无询价'}
            </EmptyTitle>
            {example && <EmptyDescription>试试其他分类、渠道或搜索内容。</EmptyDescription>}
          </EmptyHeader>
          <Button variant="outline" size="sm" onClick={clear}>
            查看全部询价
          </Button>
        </Empty>
      )}
    </WorkspaceDirectory>
  );
}
