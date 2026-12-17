import { workspaceSettingsPath } from '@/config/page-paths';
import { lazy, Suspense, useEffect, useMemo, useState, type Dispatch, type SetStateAction } from 'react';
import { UsersRound, Building2, Globe2, Layers, Settings2, type LucideIcon } from 'lucide-react';
import type { LocalProfile, WorkspaceRecord } from '@/app/App';
import { WorkspaceDirectory } from '@/components/common/WorkspaceDirectory';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { useCRM } from '@/features/crm/useCRM';
import {
  crmRows,
  crmStorageKey,
  type CrmRecord,
} from '@/features/crm/crm-browser-store';
import { usesExampleData } from '@/config/data-source';
import { navigateTo } from '@/lib/browser-navigation';
import { getUiViewState, setUiViewState } from '@/lib/query-client';
import { CustomerEditor } from '@/features/crm/CustomerEditor';

type ContactCategory = 'contact' | 'company';

interface CategoryItem {
  id: ContactCategory;
  name: string;
  icon: LucideIcon;
}

export interface ContactsPageProps {
  focusId: string | null;
  onFocusHandled?: Dispatch<SetStateAction<string | null>>;
  onContactChange?: (contact: WorkspaceRecord | null) => void;
  accountEmail: string;
  profile: LocalProfile;
}

const ContactsDataGrid = lazy(() =>
  import('@/features/crm/ContactsDataGrid').then((module) => ({ default: module.ContactsDataGrid })),
);
const categories: readonly CategoryItem[] = [
  { id: 'contact', name: '联系人', icon: UsersRound },
  { id: 'company', name: '公司', icon: Building2 },
];
export function ContactsPage({
  focusId,
  onFocusHandled,
  onContactChange,
  accountEmail,
  profile,
}: ContactsPageProps) {
  const storageKey = crmStorageKey(profile, accountEmail);
  const example = usesExampleData(profile);
  const crm = useCRM(storageKey);
  const [category, setCategory] = useState<ContactCategory>(() =>
    getUiViewState<ContactCategory>('contacts:category', 'contact'),
  );
  const [channel, setChannel] = useState<string>(() =>
    getUiViewState<string>('contacts:channel', 'all'),
  );
  const [query, setQuery] = useState<string>(() =>
    getUiViewState<string>('contacts:query', ''),
  );
  const [creating, setCreating] = useState<ContactCategory | null>(null);
  const [editing, setEditing] = useState<CrmRecord | null>(null);
  const [detailId, setDetailId] = useState<string | null>(() =>
    getUiViewState<string | null>('contacts:detailId', null),
  );
  useEffect(() => {
    setUiViewState('contacts:category', category);
  }, [category]);
  useEffect(() => {
    setUiViewState('contacts:channel', channel);
  }, [channel]);
  useEffect(() => {
    setUiViewState('contacts:query', query);
  }, [query]);
  useEffect(() => {
    setUiViewState('contacts:detailId', detailId);
  }, [detailId]);
  useEffect(() => {
    if (focusId) {
      const type: ContactCategory | null = crm.companies.some(({ id }) => id === focusId)
        ? 'company'
        : crm.contacts.some(({ id }) => id === focusId)
          ? 'contact'
          : null;
      if (type) {
        setCategory(type);
        setDetailId(focusId);
        setChannel('all');
        setQuery('');
      }
      onFocusHandled?.((current) => (current === focusId ? null : current));
    }
  }, [focusId, crm.companies, crm.contacts, onFocusHandled]);
  const inCategory = useMemo(() => crmRows(crm, category), [crm, category]);
  const selectedContact = useMemo(() => {
    const row = inCategory.find(({ id }) => id === detailId);
    return row ? { ...row, crmSource: example ? 'example' : 'browser' } : null;
  }, [inCategory, detailId, example]);
  useEffect(() => {
    onContactChange?.(selectedContact);
  }, [onContactChange, selectedContact]);
  useEffect(() => {
    if (channel !== 'all' && !crm.sources.some((source) => source.id === channel))
      setChannel('all');
  }, [crm.sources, channel]);
  const rows = inCategory.filter(
    (item) =>
      (channel === 'all' || channel === item.sourceId) &&
      [item.id, item.name, item.company, item.contact, item.status, item.channel, item.note]
        .join(' ')
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
  );
  const clear = (): void => {
    setChannel('all');
    setQuery('');
  };
  return (
    <>
      <WorkspaceDirectory
        showHeading={false}
        sidebarLabel="客户侧栏"
        mainLabel="客户列表"
        searchLabel="搜索客户"
        searchPlaceholder="搜索姓名、公司或联系方式…"
        query={query}
        onQueryChange={setQuery}
        categoryLabel="客户类型"
        categories={categories.map((item) => ({
          ...item,
          count: item.id === 'contact' ? crm.contacts.length : crm.companies.length,
        }))}
        category={category}
        onCategoryChange={(next: string) => {
          setDetailId(null);
          setCategory(next === 'company' ? 'company' : 'contact');
        }}
        channelLabel="来源"
        channels={[
          { id: 'all', name: '所有来源', icon: Layers },
          ...crm.sources.map((source) => ({ ...source, icon: Globe2 })),
        ].map((item) => ({
          ...item,
          count: inCategory.filter((row) => item.id === 'all' || row.sourceId === item.id).length,
        }))}
        channel={channel}
        onChannelChange={setChannel}
        title={category === 'company' ? '公司' : '联系人'}
        resultText={`${rows.length} 条记录`}
        filtered={channel !== 'all' || Boolean(query)}
        onClear={clear}
        demoNote={
          storageKey === null ? undefined : example ? '示例客户' : '客户资料仅保存在当前浏览器'
        }
        sidebarFooter={
          <Button
            variant="ghost"
            size="sm"
            className="mt-3"
            onClick={() => navigateTo(workspaceSettingsPath('crm'))}
          >
            <Settings2 />
            管理来源
          </Button>
        }
      >
        <Suspense fallback={<Skeleton className="h-64 w-full" />}>
          <ContactsDataGrid
            key={category + channel + query}
            rows={rows}
            selected={selectedContact}
            onSelect={setDetailId}
            type={category}
            onEdit={setEditing}
            onCreate={storageKey === null ? undefined : setCreating}
            accountEmail={accountEmail}
            profile={profile}
            storageKey={storageKey}
          />
        </Suspense>
      </WorkspaceDirectory>
      {creating && (
        <CustomerEditor
          type={creating}
          existing={undefined}
          storageKey={storageKey}
          example={example}
          close={() => setCreating(null)}
          onCreated={(type: ContactCategory) => {
            setCategory(type);
            clear();
          }}
        />
      )}
      {editing && (
        <CustomerEditor
          type={editing.type ?? category}
          existing={editing}
          storageKey={storageKey}
          example={example}
          close={() => setEditing(null)}
          onCreated={() => {}}
        />
      )}
    </>
  );
}
