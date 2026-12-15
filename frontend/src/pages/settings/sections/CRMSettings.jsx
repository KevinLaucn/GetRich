import { useState } from 'react';
import { GripVertical, ListFilter, Pencil, Plus, Trash2, TrendingUp, UsersRound } from 'lucide-react';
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
  crmStorageKey, levelInUse, readCRM, replaceCRMClassification, saveCRM, sourceInUse,
} from '@/features/crm/crm-browser-store';
import { SettingsGroup, SettingsRow } from '../components/SettingsGroup';

const classifications = {
  levels: { title: '客户等级', label: '等级', inUse: levelInUse },
  sources: { title: '客户来源', label: '来源', inUse: sourceInUse },
};

function CategoryManageModal({ category, entries, inUse, onClose, onSave }) {
  const [items, setItems] = useState(entries);
  const [editingId, setEditingId] = useState(null);
  const [error, setError] = useState('');
  function save() {
    try {
      onSave(items);
    } catch (reason) {
      setError(reason?.message || '未能保存分类');
    }
  }

  return (
    <Modal title={category.title} close={onClose} width="sm:max-w-lg">
      <div className="flex flex-col gap-3">
        <Sortable value={items} onValueChange={setItems} getItemValue={(item) => item.id} className="flex flex-col gap-2">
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
                      onChange={(event) => {
                        setError('');
                        setItems((current) =>
                          current.map((entry) =>
                            entry.id === item.id ? { ...entry, name: event.target.value } : entry,
                          ),
                        );
                      }}
                      onKeyDown={(event) => {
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

export function CRMSettings({ profile, accountEmail }) {
  const storageKey = crmStorageKey(profile, accountEmail);
  const crm = useCRM(storageKey);
  const [editing, setEditing] = useState(null);
  const editingKey = editing?.storageKey === storageKey ? editing?.key : null;

  return (
    <div className="flex flex-col gap-5">
      <SettingsGroup id="crm-management" title="客户管理" icon={UsersRound}>
        {pendingRules.management.map((title) => <SettingsRow key={title} title={title} description="未接入" />)}
      </SettingsGroup>
      <SettingsGroup id="crm-classifications" title="客户分类" icon={ListFilter}>
        {Object.entries(classifications).map(([key, category]) => (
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
              disabled={storageKey === null} onClick={() => setEditing({ key, storageKey, entries: crm[key] })}>
              管理
            </Button>
          </SettingsRow>
        ))}
        {pendingRules.classifications.map((title) => <SettingsRow key={title} title={title} description="未接入" />)}
      </SettingsGroup>
      <SettingsGroup id="crm-sales-followup" title="销售与跟进" icon={TrendingUp}>
        {pendingRules.followup.map((title) => <SettingsRow key={title} title={title} description="未接入" />)}
      </SettingsGroup>
      {editingKey && storageKey !== null && (
        <CategoryManageModal
          key={editingKey}
          category={classifications[editingKey]}
          entries={editing.entries}
          inUse={(id) => classifications[editingKey].inUse(crm, id)}
          onClose={() => setEditing(null)}
          onSave={(items) => {
            const latest = readCRM(storageKey);
            if (latest[editingKey] !== editing.entries) throw new Error('分类已更新，请关闭后重新打开');
            saveCRM(replaceCRMClassification(latest, editingKey, items), storageKey);
            setEditing(null);
          }}
        />
      )}
    </div>
  );
}
