import { useState, type ChangeEvent, type KeyboardEvent } from 'react';
import { GripVertical, ListFilter, Pencil, Plus, Trash2, TrendingUp, UsersRound } from 'lucide-react';
import type { LocalProfile } from '@/app/App';
import { Modal } from '@/components/common/Modal';
import { WorkspaceInput } from '@/components/common/WorkspaceField';
import { Badge } from '@/components/reui/badge';
import { Sortable, SortableItem, SortableItemHandle } from '@/components/reui/sortable';
import { Button } from '@/components/ui/button';
import { DialogFooter } from '@/components/ui/dialog';
import { Item, ItemActions, ItemContent, ItemMedia, ItemTitle } from '@/components/ui/item';
import { Separator } from '@/components/ui/separator';
import { useCRM } from '@/features/crm/useCRM';
import { createId } from '@/lib/id';
import {
  crmStorageKey,
  levelInUse,
  readCRM,
  replaceCRMClassification,
  saveCRM,
  sourceInUse,
  type CrmDataSnapshot,
} from '@/features/crm/crm-browser-store';
import {
  createCrmClassificationApi,
  deleteCrmClassificationApi,
  reorderCrmClassificationsApi,
  updateCrmClassificationApi,
} from '@/services/crm';
import { SettingsGroup, SettingsRow } from '../components/SettingsGroup';

type CrmClassificationKey = 'levels' | 'sources';

interface CrmClassificationEntry {
  id: string;
  name: string;
}

interface ClassificationMeta {
  title: string;
  label: string;
  inUse: (crm: CrmDataSnapshot, id: string) => boolean;
}

interface EditingCategory {
  key: CrmClassificationKey;
  storageKey: string;
  entries: CrmClassificationEntry[];
}

export interface CRMSettingsProps {
  profile: LocalProfile;
  accountEmail: string;
}

const classifications: Record<CrmClassificationKey, ClassificationMeta> = {
  levels: { title: '客户等级', label: '等级', inUse: levelInUse },
  sources: { title: '客户来源', label: '来源', inUse: sourceInUse },
};

interface CategoryManageModalProps {
  category: ClassificationMeta;
  entries: readonly CrmClassificationEntry[];
  inUse: (id: string) => boolean;
  onClose: () => void;
  onSave: (items: CrmClassificationEntry[]) => void;
}

function CategoryManageModal({ category, entries, inUse, onClose, onSave }: CategoryManageModalProps) {
  const [items, setItems] = useState<CrmClassificationEntry[]>(() => [...entries]);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [error, setError] = useState<string>('');
  function save(): void {
    try {
      onSave(items);
    } catch (reason: unknown) {
      setError((reason instanceof Error ? reason.message : '') || '未能保存分类');
    }
  }

  return (
    <Modal title={category.title} close={onClose} width="sm:max-w-lg">
      <div className="flex flex-col gap-3">
        <Sortable value={items} onValueChange={setItems} getItemValue={(item: CrmClassificationEntry) => item.id} className="flex flex-col gap-2">
          {items.map((item) => (
            <SortableItem key={item.id} value={item.id}>
              <Item variant="outline" size="sm">
                <ItemMedia>
                  <SortableItemHandle className="text-muted-foreground hover:text-foreground">
                    <GripVertical className="size-4" aria-hidden="true" />
                  </SortableItemHandle>
                </ItemMedia>
                <ItemContent className="min-w-0">
                  {editingId === item.id ? (
                    <WorkspaceInput
                      aria-label={category.label + '名称'}
                      className="h-7 rounded-[var(--radius-lg)]"
                      value={item.name}
                      onChange={(event: ChangeEvent<HTMLInputElement>) => {
                        setError('');
                        setItems((current) =>
                          current.map((entry) =>
                            entry.id === item.id ? { ...entry, name: event.target.value } : entry,
                          ),
                        );
                      }}
                      onKeyDown={(event: KeyboardEvent<HTMLInputElement>) => {
                        if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
                        event.preventDefault();
                        setEditingId(null);
                      }}
                    />
                  ) : (
                    <ItemTitle className="truncate">{item.name || '未命名'}</ItemTitle>
                  )}
                </ItemContent>
                <ItemActions>
                  <Button type="button" variant="ghost" size="icon-xs" aria-label={'重命名' + item.name} onClick={() => setEditingId(item.id)}>
                    <Pencil className="size-3.5 text-muted-foreground" aria-hidden="true" />
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label={inUse(item.id) ? item.name + '仍有客户使用，不能删除' : '删除' + item.name}
                    disabled={inUse(item.id)}
                    onClick={() => {
                      setError('');
                      setItems((current) => current.filter(({ id }) => id !== item.id));
                    }}
                  >
                    <Trash2 className="size-3.5 text-muted-foreground" aria-hidden="true" />
                  </Button>
                </ItemActions>
              </Item>
            </SortableItem>
          ))}
        </Sortable>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="w-full border-dashed text-muted-foreground"
          onClick={() => {
            const id = createId('crm-cat');
            setItems((current) => [...current, { id, name: '' }]);
            setEditingId(id);
            setError('');
          }}
        >
          <Plus className="size-3.5" aria-hidden="true" />
          添加{category.label}
        </Button>
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        <Separator />
        <DialogFooter>
          <Button type="button" variant="outline" radius="lg" onClick={onClose}>取消</Button>
          <Button type="button" radius="lg" onClick={save}>保存</Button>
        </DialogFooter>
      </div>
    </Modal>
  );
}

const pendingRules = {
  management: ['重复客户检测', '客户自动创建'],
  classifications: ['客户类型', '客户状态', '所属行业'],
  followup: ['销售阶段', '跟进方式', '默认跟进周期', '客户跟进提醒', '成交失败原因'],
};

export function CRMSettings({ profile, accountEmail }: CRMSettingsProps) {
  const storageKey = crmStorageKey(profile, accountEmail) as string | null;
  const crm = useCRM(storageKey, profile, accountEmail);
  const [editing, setEditing] = useState<EditingCategory | null>(null);
  const editingKey = editing?.storageKey === storageKey ? editing?.key : null;

  return (
    <div className="flex flex-col gap-5">
      <SettingsGroup id="crm-management" title="客户管理" icon={UsersRound}>
        {pendingRules.management.map((title) => <SettingsRow key={title} title={title} description="未接入" />)}
      </SettingsGroup>
      <SettingsGroup id="crm-classifications" title="客户分类" icon={ListFilter}>
        {(Object.entries(classifications) as [CrmClassificationKey, ClassificationMeta][]).map(
          ([key, category]) => (
            <SettingsRow
              key={key}
              title={
                <div>
                  <span>{category.title}</span>
                  {crm[key].length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {crm[key].map((item) => <Badge key={item.id} variant="outline" size="lg">{item.name}</Badge>)}
                    </div>
                  )}
                </div>
              }
              description={storageKey === null ? '空状态不保存分类' : undefined}
            >
              <Button type="button" variant="outline" size="sm" aria-label={'管理' + category.title}
                disabled={storageKey === null} onClick={() => storageKey !== null && setEditing({ key, storageKey, entries: crm[key] })}>
                管理
              </Button>
            </SettingsRow>
          ),
        )}
        {pendingRules.classifications.map((title) => <SettingsRow key={title} title={title} description="未接入" />)}
      </SettingsGroup>
      <SettingsGroup id="crm-sales-followup" title="销售与跟进" icon={TrendingUp}>
        {pendingRules.followup.map((title) => <SettingsRow key={title} title={title} description="未接入" />)}
      </SettingsGroup>
      {editing && editingKey && storageKey !== null && (
        <CategoryManageModal
          key={editingKey}
          category={classifications[editingKey]}
          entries={editing.entries}
          inUse={(id) => classifications[editingKey].inUse(crm, id)}
          onClose={() => setEditing(null)}
          onSave={async (items) => {
            if (crm.isServerBacked) {
              const kind = editingKey === 'levels' ? 'level' : 'source';
              const existingMap = new Map(editing.entries.map((e) => [e.id, e]));
              const nextIds = new Set(items.map((i) => i.id));
              for (const prev of editing.entries) {
                if (!nextIds.has(prev.id)) {
                  await deleteCrmClassificationApi(kind, prev.id);
                }
              }
              const orderedIds: string[] = [];
              for (const item of items) {
                const prev = existingMap.get(item.id);
                if (!prev) {
                  const created = await createCrmClassificationApi({ kind, name: item.name });
                  orderedIds.push(created.id);
                } else {
                  if (prev.name !== item.name) {
                    await updateCrmClassificationApi(kind, item.id, { name: item.name });
                  }
                  orderedIds.push(item.id);
                }
              }
              if (orderedIds.length > 0) {
                await reorderCrmClassificationsApi(kind, orderedIds);
              }
              setEditing(null);
              return;
            }
            const latest = readCRM(storageKey);
            if (JSON.stringify(latest[editingKey]) !== JSON.stringify(editing.entries)) {
              throw new Error('分类已更新，请关闭后重新打开');
            }
            saveCRM(replaceCRMClassification(latest, editingKey, items), storageKey);
            setEditing(null);
          }}
        />
      )}
    </div>
  );
}
