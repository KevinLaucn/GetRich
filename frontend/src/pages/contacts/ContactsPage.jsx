import { workspaceSettingsPath } from '@/config/page-paths';
import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { UsersRound, Building2, Globe2, Layers, Settings2 } from 'lucide-react';
import { WorkspaceDirectory } from '@/components/common/WorkspaceDirectory';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { useCRM } from '@/features/crm/useCRM';
import { crmRows, crmStorageKey } from '@/features/crm/crm-browser-store';
import { usesExampleData } from '@/config/data-source';
import { navigateTo } from '@/lib/browser-navigation';
import { CustomerEditor } from '@/features/crm/CustomerEditor';
const ContactsDataGrid = lazy(() =>
  import('@/features/crm/ContactsDataGrid').then((module) => ({ default: module.ContactsDataGrid })),
);
const categories = [
  { id: 'contact', name: '联系人', icon: UsersRound },
  { id: 'company', name: '公司', icon: Building2 },
];
export function ContactsPage({ focusId, onFocusHandled, onContactChange, accountEmail, profile }) {
  const storageKey = crmStorageKey(profile, accountEmail);
  const example = usesExampleData(profile);
  const crm = useCRM(storageKey);
  const [category, setCategory] = useState('contact');
  const [channel, setChannel] = useState('all');
  const [query, setQuery] = useState('');
  const [creating, setCreating] = useState(null);
  const [editing, setEditing] = useState(null);
  const [detailId, setDetailId] = useState(null);
  useEffect(() => {
    if (focusId) {
      const type = crm.companies.some(({ id }) => id === focusId)
        ? 'company'
        : crm.contacts.some(({ id }) => id === focusId) ? 'contact' : null;
      if (type) {
        setCategory(type);
        setDetailId(focusId);
        setChannel('all');
        setQuery('');
      }
      onFocusHandled?.((current) => current === focusId ? null : current);
    }
  }, [focusId, crm.companies, crm.contacts, onFocusHandled]);
  const selectedContact = useMemo(() => {
    const row = crmRows(crm, category).find(({ id }) => id === detailId);
    return row ? { ...row, crmSource: example ? 'example' : 'browser' } : null;
  }, [crm, category, detailId, example]);
  useEffect(() => {
    onContactChange?.(selectedContact);
  }, [onContactChange, selectedContact]);
  useEffect(() => {
    if (channel !== 'all' && !crm.sources.some((source) => source.id === channel))
      setChannel('all');
  }, [crm.sources, channel]);
  const inCategory = crmRows(crm, category);
  const rows = inCategory.filter(
    (item) =>
      (channel === 'all' || channel === item.sourceId) &&
      [item.id, item.name, item.company, item.contact, item.status, item.channel, item.note]
        .join(' ')
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
  );
  const clear = () => {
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
        onCategoryChange={(next) => {
          setDetailId(null);
          setCategory(next);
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
          storageKey={storageKey}
          example={example}
          close={() => setCreating(null)}
          onCreated={(type) => {
            setCategory(type);
            clear();
          }}
        />
      )}
      {editing && (
        <CustomerEditor
          type={editing.type}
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
