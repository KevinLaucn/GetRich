import { useState } from 'react';
import { GripVertical, Plus, Pencil, Trash2 } from 'lucide-react';
import { Sortable, SortableItem, SortableItemHandle } from '@/components/reui/sortable';
import {
  Frame,
  FrameHeader,
  FrameTitle,
  FrameDescription,
  FramePanel,
} from '@/components/reui/frame';
import { Button } from '@/components/ui/button';
import { Field, FieldLabel, FieldError } from '@/components/ui/field';
import { WorkspaceInput } from '@/components/common/WorkspaceField';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
import { useCRM } from '@/hooks/useCRM';
import {
  readCRM,
  saveCRM,
  crmStorageKey,
  validateSourceName,
  sourceInUse,
  validateLevelName,
  levelInUse,
} from '@/services/crm';
import { createId } from '@/lib/id';

export function CRMSettings({ profile, accountEmail }) {
  const storageKey = crmStorageKey(profile, accountEmail);
  return (
    <div className="flex flex-col gap-6">
      <CRMOptionSettings key={storageKey + ':sources'} storageKey={storageKey} kind="sources" />
      <CRMOptionSettings key={storageKey + ':levels'} storageKey={storageKey} kind="levels" />
    </div>
  );
}

function CRMOptionSettings({ storageKey, kind }) {
  const crm = useCRM(storageKey);
  const isLevel = kind === 'levels';
  const label = isLevel ? '等级' : '来源';
  const items = crm[kind];
  const [editing, setEditing] = useState(null);
  const [error, setError] = useState('');
  function persist(next) {
    try {
      saveCRM(next, storageKey);
      setError('');
      return true;
    } catch {
      setError('无法保存，请检查浏览器存储是否可用');
      return false;
    }
  }
  function submit(event) {
    event.preventDefault();
    const name = String(new FormData(event.currentTarget).get('source')).trim();
    const current = readCRM(storageKey);
    const message = (isLevel ? validateLevelName : validateSourceName)(
      current[kind],
      name,
      editing.id,
    );
    if (message) {
      setError(message);
      return;
    }
    const sources = editing.id
      ? current[kind].map((source) => (source.id === editing.id ? { ...source, name } : source))
      : [...current[kind], { id: createId(isLevel ? 'level' : 'source'), name }];
    if (persist({ ...current, [kind]: sources })) setEditing(null);
  }
  return (
    <Frame>
      <FrameHeader>
        <FrameTitle>客户{label}</FrameTitle>
        <FrameDescription>
          {isLevel
            ? '拖动手柄调整顺序，联系人和公司的等级选项会同步更新。未选择等级的客户显示“—”。'
            : '拖动手柄调整顺序，客户侧栏会同步更新。“所有来源”固定显示，不参与配置。'}
          保存在当前浏览器。
        </FrameDescription>
      </FrameHeader>
      <FramePanel className="flex flex-col gap-4">
        <Button
          disabled={storageKey === null}
          variant="outline"
          size="sm"
          onClick={() => {
            setEditing({ name: '' });
            setError('');
          }}
        >
          <Plus />
          添加{label}
        </Button>
        <Sortable
          value={items}
          onValueChange={(sources) => persist({ ...readCRM(storageKey), [kind]: sources })}
          getItemValue={(source) => source.id}
          className="flex flex-col gap-2"
        >
          {items.map((source) => (
            <SortableItem
              key={source.id}
              value={source.id}
              className="flex items-center gap-2 border-b border-border bg-background py-2"
            >
              <SortableItemHandle
                render={
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`拖动排序${label} ${source.name}`}
                  />
                }
              >
                <GripVertical />
              </SortableItemHandle>
              <span className="min-w-0 flex-1 truncate text-sm">{source.name}</span>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={`编辑${label} ${source.name}`}
                onClick={() => {
                  setEditing(source);
                  setError('');
                }}
              >
                <Pencil />
              </Button>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={`删除${label} ${source.name}`}
                onClick={() => {
                  const current = readCRM(storageKey);
                  if ((isLevel ? levelInUse : sourceInUse)(current, source.id)) {
                    setError(`此${label}仍有客户使用，请先调整客户${label}后再删除`);
                    return;
                  }
                  persist({
                    ...current,
                    [kind]: current[kind].filter((item) => item.id !== source.id),
                  });
                }}
              >
                <Trash2 />
              </Button>
            </SortableItem>
          ))}
        </Sortable>
        {!items.length && (
          <p className="text-sm text-muted-foreground">
            尚无{label}
            {storageKey !== null ? `，请添加一个${label}` : ''}。
          </p>
        )}
        {error && !editing && <FieldError>{error}</FieldError>}
        <p className="text-xs text-muted-foreground">
          手柄也支持键盘：空格选中，上下方向键移动，空格确认，Esc 取消。改名不会改变已有客户的
          {label}关联。
        </p>
        <Dialog
          open={Boolean(editing)}
          onOpenChange={(value) => {
            if (!value) {
              setEditing(null);
              setError('');
            }
          }}
        >
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{editing?.id ? `编辑${label}` : `添加${label}`}</DialogTitle>
              <DialogDescription>{label}会同时用于联系人和公司。</DialogDescription>
            </DialogHeader>
            <form onSubmit={submit} className="flex flex-col gap-4">
              <Field>
                <FieldLabel htmlFor={`${kind}-name`}>{label}名称</FieldLabel>
                <WorkspaceInput
                  id={`${kind}-name`}
                  name="source"
                  defaultValue={editing?.name}
                  required
                  maxLength={40}
                  autoFocus
                />
                {error && <FieldError>{error}</FieldError>}
              </Field>
              <DialogFooter>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    setEditing(null);
                    setError('');
                  }}
                >
                  取消
                </Button>
                <Button type="submit">保存{label}</Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      </FramePanel>
    </Frame>
  );
}
